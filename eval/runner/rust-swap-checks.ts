#!/usr/bin/env bun
/**
 * Rust swap checks: free, keyless checks of what a user needs before moving a brain to the Rust engine.
 *
 *   GBRAIN_RUST_ENGINE_ADDON=<built .node> bun eval/runner/rust-swap-checks.ts --gbrain ../gbrain@<ref> \
 *     [--only id,id] [--json out.json]
 *
 * Checks:
 *   addon-matches-build      the Rust addon under test was built from this gbrain's rust/ sources. gbrain names a build
 *                            by `engineBuild`, a SHA-256 over the rust/ tree (rust/crates/gbrain-napi/build_digest.rs).
 *                            This runner computes the same digest from the gbrain under test and compares. A stale
 *                            addon (built from other sources) fails, so every other Rust result names the code it ran.
 *   backup-roundtrip         a Rust brain backed up with `gbrain backup` restores into a new home with every page,
 *                            title, body and keyword hit the same, read back in a fresh process.
 *   older-format-restore     a Rust backup made by an older build, in an older store format (a pinned format-7 archive,
 *                            eval/data/rust-swap/), restores and the restored store reads at the current format.
 *   zero-row-readiness       swap readiness never says READY when a count of compared rows is zero. Uses gbrain's own
 *                            evaluator (src/core/engine-swap/readiness.ts) on a status document that is READY as a
 *                            control, then with each compared-row count set to zero.
 *   oneshot-put-coverage     with the shadow on at write rate 1 on a Postgres brain, the saves of one-shot `gbrain put`
 *                            processes (each opens the brain for one write and exits) are compared with the Rust shadow.
 *                            Coverage is compared saves over saves made; the check fails while coverage is 0. Needs
 *                            LIFECYCLE_PG_URL (a Postgres it may create and drop databases on) as well as the addon.
 *   exact-json-numbers       frontmatter numbers written as 1.50, 1e2 and a 20-digit integer keep the digits Postgres
 *                            prints (1.50, 100, every digit) through PGLite, Postgres and the Rust shadow seed. The
 *                            Rust store is compared with the Postgres brain it was seeded from on the export byte count
 *                            (listExportPageKeys) and, where the build has it, the purge needle scan
 *                            (listPurgeVersionBodies). The numbers are written with SQL: a number that passes through
 *                            JavaScript is already a double. Needs LIFECYCLE_PG_URL as well as the addon.
 *   ledger-append-fault      with the shadow on at sample rate 1 on a Postgres brain, the day's ledger file is made
 *                            unwritable (a directory stands in its place) for three compared reads. The check fails
 *                            unless a fault is recorded and swap readiness criterion 9 stops passing. Needs
 *                            LIFECYCLE_PG_URL as well as the addon.
 *
 *   save-pause-10k           (slow, run only when --only names it) on a 10,000-page Rust brain, the share of single
 *                            saves through gbrain's import path that take over 0.5 s. The threshold (no such save) is a
 *                            proposal, printed as one; the numbers are the observation.
 *
 * The Rust checks need the Rust addon (GBRAIN_RUST_ENGINE_ADDON); without it they are engine_not_supported_by_runner.
 * zero-row-readiness is engine-independent: it reads a status document, not a brain.
 * Statuses, exit codes and the step format follow engine-edge-checks.ts. No model or embedding call is made.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { ENGINE_NOT_SUPPORTED_BY_RUNNER, openEvalEngine } from './eval-engine.ts';
import { checkStatus, expectThat, exitCodeFor, renderEdgeResults, step, type EdgeCheckResult, type EdgeStep } from './engine-edge-checks.ts';

export const RUST_SWAP_DATA = join(import.meta.dir, '..', 'data', 'rust-swap');

// ─── engineBuild, as gbrain's build_digest.rs computes it ─────────────────────────────────────────────────────────────

/** Root entries and file names build_digest.rs leaves out (keep in step with SKIP_DIRS / SKIP_FILES there). */
export const ENGINE_BUILD_SKIP_DIRS = ['target', 'bench', 'smoke', 'scripts', '.git'] as const;
export const ENGINE_BUILD_SKIP_FILES = ['deny.toml', '.gitignore'] as const;

/**
 * SHA-256 over every file under `rustDir` that can change the addon, in sorted relative-path order, each hashed as
 * `path NUL length NUL bytes`. Skips the root entries above, the file names above at any depth and Markdown files.
 * A symlink to a file is followed; a symlink to a directory (other than a skipped root entry) is refused.
 */
export function engineBuildDigest(rustDir: string): string {
  const files: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (rel === '' && (ENGINE_BUILD_SKIP_DIRS as readonly string[]).includes(name)) continue;
      const l = lstatSync(path);
      if (l.isDirectory()) walk(path, rel ? `${rel}/${name}` : name);
      else if (l.isSymbolicLink() && statSync(path).isDirectory()) throw new Error(`engineBuild: ${path} is a symlink to a directory`);
      else if (!(ENGINE_BUILD_SKIP_FILES as readonly string[]).includes(name) && !name.endsWith('.md')) files.push(rel ? `${rel}/${name}` : name);
    }
  };
  walk(rustDir, '');
  // Rust sorts the relative path strings byte-wise; JS default sort is by UTF-16 code unit, the same for ASCII paths.
  files.sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  const h = createHash('sha256');
  for (const f of files) {
    const bytes = readFileSync(join(rustDir, f));
    h.update(f); h.update(Buffer.from([0])); h.update(String(bytes.length)); h.update(Buffer.from([0])); h.update(bytes);
  }
  return h.digest('hex');
}

// ─── zero-row readiness ───────────────────────────────────────────────────────────────────────────────────────────────

const READINESS_NOW = new Date('2026-12-01T00:00:00Z');

/** A status document gbrain's evaluator reads as READY (the shape gbrain's own readiness test uses). */
export function readyStatus(): Record<string, any> {
  const byDay: Record<string, number> = {};
  for (let i = 0; i < 20; i++) byDay[new Date(READINESS_NOW.getTime() - i * 86_400_000).toISOString().slice(0, 10)] = 100;
  return {
    epoch_id: 'e1', epoch_started_at: '2026-11-10T00:00:00Z',
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T12:00:00Z' },
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 2, capability_missing: 0, qualifying_writes: { by_day: byDay, first_seen: new Date(READINESS_NOW.getTime() - 20 * 86_400_000).toISOString() } },
    fingerprints: { checked_rows: 900, mismatches: 0, probe: { state: 'pass', checked_at: '2026-11-30T00:00:00Z', server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: '2026-11-30T00:00:00Z' },
    seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: 0 },
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    privacy_diverged: 0,
    bench: { pairs: 150, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 },
    drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, team_brain: false, preview_target: true },
  };
}

/** Each way a status document can hold zero compared rows while every other field stays clean. */
export const ZERO_ROW_CASES: ReadonlyArray<{ id: string; what: string; patch: (d: Record<string, any>) => void }> = [
  { id: 'write-comparisons', what: 'zero compared writes', patch: d => { d.write_comparisons.comparable = 0; d.write_comparisons.uncomparable = 0; } },
  { id: 'reads', what: 'zero successful read comparisons', patch: d => { for (const o of d.reads.ops) o.successful = 0; } },
  { id: 'reads-empty', what: 'no read operation compared at all', patch: d => { d.reads.ops = []; } },
  { id: 'fingerprints', what: 'zero fingerprinted fact rows', patch: d => { d.fingerprints.checked_rows = 0; } },
  { id: 'all', what: 'every compared-row count zero', patch: d => {
    d.write_comparisons.comparable = 0; d.write_comparisons.uncomparable = 0; for (const o of d.reads.ops) o.successful = 0;
    d.fingerprints.checked_rows = 0; d.bench.pairs = 0; d.follower.applied_rows = 0;
  } },
];

/**
 * Zero counts that do not gate by design, checked so a change to them is seen: speed (criterion 8) is reported and
 * never gates the opt-in swap (gbrain decision D23), and the follower's health is its lag, queue and coverage
 * watermark, not how many rows it applied.
 */
export const ZERO_ROW_NOT_GATING: ReadonlyArray<{ id: string; what: string; patch: (d: Record<string, any>) => void }> = [
  { id: 'bench', what: 'zero bench pairs', patch: d => { d.bench.pairs = 0; } },
  { id: 'follower', what: 'zero applied follower rows', patch: d => { d.follower.applied_rows = 0; } },
];

type Evaluate = (doc: unknown, now?: Date) => { verdict: string; criteria: Array<{ n: number; name: string; state: string; detail: string }> };

// ─── Check context ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface SwapContext {
  gut: GbrainUnderTest;
  load<T = Record<string, unknown>>(subpath: string): Promise<T>;
  /** The addon path GBRAIN_RUST_ENGINE_ADDON names, or null. */
  addonPath: string | null;
  scratch: string;
}

export interface SwapCheck { id: string; title: string; needsAddon: boolean; /** Run only when --only names it. */ slow?: boolean; run(ctx: SwapContext, record: (s: EdgeStep) => void): Promise<void> }

const KIND = 'rust' as const;

async function loadAddon(ctx: SwapContext): Promise<any> {
  const { loadRustAddon } = await ctx.load<{ loadRustAddon: (o: unknown) => Promise<any> }>('src/core/rust-engine/addon-loader.ts');
  return loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ctx.addonPath! } });
}

/** A minimal Rust home: `<root>/.gbrain/config.json` naming a Rust brain at `<root>/.gbrain/brain.rust`. */
function makeRustHome(root: string): string {
  const brain = join(root, '.gbrain', 'brain.rust');
  mkdirSync(join(root, '.gbrain'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: brain, embedding_disabled: true }), { mode: 0o600 });
  return brain;
}

/** Invented pages: plain notes, a long body, unicode, and a page with frontmatter numbers. */
export const ROUNDTRIP_PAGES: ReadonlyArray<{ slug: string; title: string; body: string; word: string }> = [
  { slug: 'notes/alpha-example', title: 'Alpha example', body: 'The quarterly offsite moved to the lighthouse venue.', word: 'lighthouse' },
  { slug: 'notes/beta-example', title: 'Beta example', body: 'Widget-co renewed its contract for three years.', word: 'renewed' },
  { slug: 'people/alice-example', title: 'Alice Example', body: 'Alice prefers async updates over standing meetings.', word: 'async' },
  { slug: 'concepts/unicode-example', title: 'Ünïcødé example', body: 'Café menus list crème brûlée and 東京 ramen.', word: 'ramen' },
  { slug: 'notes/long-example', title: 'Long example', body: Array.from({ length: 200 }, (_, i) => `Paragraph ${i} about the harbour survey.`).join('\n\n'), word: 'harbour' },
];

/** Child mode: open a Rust brain the normal way in a fresh process and print what it reads. */
async function reopenChild(argv: string[]): Promise<number> {
  const [gbrainRoot, addonPath, dir, wordsJson] = argv as [string, string, string, string];
  const { loadRustAddon } = await import(join(gbrainRoot, 'src/core/rust-engine/addon-loader.ts')) as any;
  const { openRustEngine } = await import(join(gbrainRoot, 'src/core/rust-engine.ts')) as any;
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: addonPath } });
  const engine = openRustEngine({ addon, databasePath: dir });
  await engine.connect({ engine: 'rust', database_path: dir });
  try {
    const out: Record<string, unknown> = {};
    for (const { slug, word } of JSON.parse(wordsJson) as Array<{ slug: string; word: string }>) {
      const p = await engine.getPage(slug);
      const hits = await engine.searchKeyword(word, { limit: 10 });
      out[slug] = { title: p?.title ?? null, compiled_truth: p?.compiled_truth ?? null, hit: hits.some((h: any) => h.slug === slug) };
    }
    process.stdout.write(JSON.stringify(out) + '\n');
  } finally { await engine.disconnect(); }
  return 0;
}

async function readInFreshProcess(ctx: SwapContext, dir: string, pages: ReadonlyArray<{ slug: string; word: string }>): Promise<Record<string, { title: string | null; compiled_truth: string | null; hit: boolean }>> {
  const child = Bun.spawn(['bun', import.meta.path, '--reopen-child', ctx.gut.root, ctx.addonPath!, dir, JSON.stringify(pages.map(p => ({ slug: p.slug, word: p.word })))], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`the fresh process could not read the restored brain (exit ${code}): ${err.trim().slice(-400)}`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

// ─── Checks ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const addonMatchesBuildCheck: SwapCheck = {
  id: 'addon-matches-build',
  title: 'the Rust addon under test was built from this gbrain\'s rust/ sources',
  needsAddon: true,
  async run(ctx, record) {
    const rustDir = join(ctx.gut.root, 'rust');
    const control = await step(KIND, record, 'control: the gbrain under test has a rust/ tree to name a build', async () => {
      expectThat(existsSync(join(rustDir, 'Cargo.toml')), `${rustDir} has no Cargo.toml, so this gbrain names no Rust build`);
    });
    if (control.status !== 'pass') return;
    await step(KIND, record, 'the addon\'s engineBuild equals the digest of the gbrain under test\'s rust/ tree', async () => {
      const addon = await loadAddon(ctx);
      const want = engineBuildDigest(rustDir);
      const got = String(addon.engineBuild);
      const sha = createHash('sha256').update(readFileSync(ctx.addonPath!)).digest('hex');
      expectThat(got === want, `stale addon: it reports engineBuild ${got}, but the gbrain under test's rust/ sources hash to ${want} (addon file sha256 ${sha}); rebuild it with bun run rust:build in that checkout`);
      return { step: 'the addon\'s engineBuild equals the digest of the gbrain under test\'s rust/ tree', status: 'pass', detail: `engineBuild ${got}, formats ${JSON.stringify(addon.formatVersions)}, file sha256 ${sha}` };
    });
  },
};

export const backupRoundtripCheck: SwapCheck = {
  id: 'backup-roundtrip',
  title: 'a Rust brain backed up and restored keeps every page, body and keyword hit',
  needsAddon: true,
  async run(ctx, record) {
    const addon = await loadAddon(ctx);
    const { openRustEngine } = await ctx.load<any>('src/core/rust-engine.ts');
    const { importFromContent } = await ctx.load<any>('src/core/import-file.ts');
    const { createBackup, restoreBackup } = await ctx.load<any>('src/core/backup/rust-snapshot.ts');
    const home = join(ctx.scratch, 'roundtrip-home');
    const brain = makeRustHome(home);
    const control = await step(KIND, record, 'control: the seeded brain reads every page and keyword hit before the backup', async () => {
      const engine = openRustEngine({ addon, databasePath: brain });
      await engine.connect({ engine: 'rust', database_path: brain });
      try {
        for (const p of ROUNDTRIP_PAGES) {
          const r = await importFromContent(engine, p.slug, `---\ntype: note\ntitle: ${JSON.stringify(p.title)}\n---\n\n${p.body}\n`, { noEmbed: true });
          expectThat(r.status !== 'error', `seeding ${p.slug} failed: ${r.error ?? JSON.stringify(r)}`);
        }
      } finally { await engine.disconnect(); }
      const seen = await readInFreshProcess(ctx, brain, ROUNDTRIP_PAGES);
      const bad = ROUNDTRIP_PAGES.filter(p => seen[p.slug]?.title !== p.title || !seen[p.slug]?.hit).map(p => p.slug);
      expectThat(bad.length === 0, `the seeded brain does not read back before any backup: ${bad.join(', ')}`);
      return { step: 'control: the seeded brain reads every page and keyword hit before the backup', status: 'pass', detail: `${ROUNDTRIP_PAGES.length} pages read back with their keyword hits` };
    });
    if (control.status !== 'pass') return;
    const archive = join(ctx.scratch, 'roundtrip.gbrain-backup');
    const made = await step(KIND, record, 'gbrain backup create writes an archive', async () => {
      const r = await createBackup({ output: archive, root: home, addon });
      expectThat(existsSync(archive), 'backup create returned but wrote no archive');
      return { step: 'gbrain backup create writes an archive', status: 'pass', detail: `format ${r.manifest?.store?.engine_format_version ?? '?'}, ${statSync(archive).size} bytes, restore blockers ${JSON.stringify(r.restore_blockers ?? [])}` };
    });
    if (made.status !== 'pass') return;
    const into = join(ctx.scratch, 'roundtrip-restored');
    const restored = await step(KIND, record, 'gbrain backup restore publishes the brain in a new home', async () => {
      const r = await restoreBackup({ archive, into, mode: 'new_brain', addon, purgeMirror: join(ctx.scratch, 'no-purge-mirror') });
      expectThat(r.brain_id?.restored !== r.brain_id?.archived, `the restored brain kept the archived brain id ${r.brain_id?.archived}`);
      return { step: 'gbrain backup restore publishes the brain in a new home', status: 'pass', detail: `new brain id, ${r.quarantined_jobs} quarantined jobs` };
    });
    if (restored.status !== 'pass') return;
    await step(KIND, record, 'a fresh process reads every page, body and keyword hit from the restored brain', async () => {
      const seen = await readInFreshProcess(ctx, join(into, '.gbrain', 'brain.rust'), ROUNDTRIP_PAGES);
      const bad: string[] = [];
      for (const p of ROUNDTRIP_PAGES) {
        const s = seen[p.slug];
        if (!s || s.title !== p.title) bad.push(`${p.slug} title ${JSON.stringify(s?.title ?? null)}`);
        else if ((s.compiled_truth ?? '').trim() !== p.body.trim()) bad.push(`${p.slug} body changed (${(s.compiled_truth ?? '').length} chars, wrote ${p.body.length})`);
        else if (!s.hit) bad.push(`${p.slug} lost its keyword hit for "${p.word}"`);
      }
      expectThat(bad.length === 0, `the restored brain differs: ${bad.join('; ')}`);
      return { step: 'a fresh process reads every page, body and keyword hit from the restored brain', status: 'pass', detail: `${ROUNDTRIP_PAGES.length} of ${ROUNDTRIP_PAGES.length} pages identical` };
    });
  },
};

export interface PinnedArchive { file: string; engine_format_version: number; size: number; sha256: string; made_by: string }

export function readPinnedArchives(): PinnedArchive[] {
  return (JSON.parse(readFileSync(join(RUST_SWAP_DATA, 'MANIFEST.json'), 'utf8')) as { archives: PinnedArchive[] }).archives;
}

export const olderFormatRestoreCheck: SwapCheck = {
  id: 'older-format-restore',
  title: 'a Rust backup made by an older build, in an older store format, restores at the current format',
  needsAddon: true,
  async run(ctx, record) {
    const archives = readPinnedArchives();
    const control = await step(KIND, record, 'control: each pinned archive is the file the manifest names', async () => {
      const wrong: string[] = [];
      for (const a of archives) {
        const bytes = readFileSync(join(RUST_SWAP_DATA, a.file));
        const sha = createHash('sha256').update(bytes).digest('hex');
        if (bytes.length !== a.size || sha !== a.sha256) wrong.push(`${a.file} is ${bytes.length} bytes sha256 ${sha}`);
      }
      expectThat(archives.length > 0 && wrong.length === 0, archives.length ? `pinned archive changed: ${wrong.join('; ')}` : 'no archive pinned');
    });
    if (control.status !== 'pass') return;
    const addon = await loadAddon(ctx);
    const formats = (addon.formatVersions as number[]) ?? [];
    const current = Math.max(...formats);
    const { restoreBackup } = await ctx.load<any>('src/core/backup/rust-snapshot.ts');
    const { verifyStoreDir } = await ctx.load<any>('src/core/rust-engine/store.ts');
    for (const a of archives) {
      const label = `a format-${a.engine_format_version} archive restores and reads at format ${current}`;
      await step(KIND, record, label, async () => {
        if (a.engine_format_version === current) return { step: label, status: 'pass', detail: `the addon writes format ${current}, the archive's own: this build has no older format to restore (not a test of the fix)` };
        expectThat(formats.includes(a.engine_format_version), `the addon does not read format ${a.engine_format_version} at all (reads ${JSON.stringify(formats)})`);
        const into = join(ctx.scratch, `older-${a.engine_format_version}`);
        let r: any;
        try { r = await restoreBackup({ archive: join(RUST_SWAP_DATA, a.file), into, mode: 'new_brain', addon, purgeMirror: join(ctx.scratch, 'no-purge-mirror') }); }
        catch (e) { throw new Error(`restore refused an archive in an older format the addon reads: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}`); }
        const brain = join(into, '.gbrain', 'brain.rust');
        const v = await verifyStoreDir(addon, brain);
        expectThat(v.verdict === 'ok', `the restored store does not verify: ${JSON.stringify(v).slice(0, 300)}`);
        expectThat(v.engine_format_version === current, `the restored store is at format ${v.engine_format_version}, not the current ${current}`);
        const seen = await readInFreshProcess(ctx, brain, [{ slug: 'notes/a', word: 'zebra' }]);
        expectThat(seen['notes/a']?.title === 'Alpha note' && seen['notes/a']?.hit === true, `the restored brain does not read the archived page: ${JSON.stringify(seen)}`);
        return { step: label, status: 'pass', detail: `restored with a new brain id (${r.brain_id?.restored !== r.brain_id?.archived}), verify ok at format ${current}, notes/a and its keyword hit read in a fresh process` };
      });
    }
  },
};

export const zeroRowReadinessCheck: SwapCheck = {
  id: 'zero-row-readiness',
  title: 'swap readiness never says READY when a count of compared rows is zero',
  needsAddon: false,
  async run(ctx, record) {
    const { evaluateReadiness } = await ctx.load<{ evaluateReadiness: Evaluate }>('src/core/engine-swap/readiness.ts');
    const control = await step(KIND, record, 'control: a complete clean status document is READY', async () => {
      const v = evaluateReadiness(readyStatus(), READINESS_NOW);
      const notPass = v.criteria.filter(c => c.state !== 'pass' && c.state !== 'reported').map(c => `${c.n} ${c.name}: ${c.state} ${c.detail}`);
      expectThat(v.verdict === 'READY', `the control document is ${v.verdict}, so this build reads the fixture differently and zero rows prove nothing: ${notPass.join('; ').slice(0, 400)}`);
      return { step: 'control: a complete clean status document is READY', status: 'pass', detail: `READY with ${v.criteria.length} criteria` };
    });
    if (control.status !== 'pass') return;
    for (const c of ZERO_ROW_CASES) {
      const label = `${c.what}: NOT READY`;
      await step(KIND, record, label, async () => {
        const doc = readyStatus(); c.patch(doc);
        const v = evaluateReadiness(doc, READINESS_NOW);
        const moved = v.criteria.filter(k => k.state !== 'pass' && k.state !== 'reported').map(k => `${k.n} ${k.state}`);
        expectThat(v.verdict !== 'READY', `READY with ${c.what}: every criterion passed on no evidence`);
        return { step: label, status: 'pass', detail: `NOT READY; criteria not passing: ${moved.join(', ')}` };
      });
    }
    for (const c of ZERO_ROW_NOT_GATING) {
      const label = `${c.what}: the verdict is left to the gating criteria (not gating by design)`;
      await step(KIND, record, label, async () => {
        const doc = readyStatus(); c.patch(doc);
        const v = evaluateReadiness(doc, READINESS_NOW);
        return { step: label, status: 'pass', detail: `${v.verdict} (recorded, not asserted)` };
      });
    }
  },
};

// ─── one-shot put coverage ──────────────────────────────────────────────────────────────────────────────────────────

/** How many one-shot puts the coverage check makes: each is a page with no links, the case gbrain can compare. */
export const ONESHOT_PUTS = 5;

export interface WriteTally { comparable: number; unexplained_difference: number; uncomparable_by_reason: Record<string, number> }

export function tallyDelta(after: WriteTally, before: WriteTally): WriteTally {
  const reasons: Record<string, number> = {};
  for (const k of new Set([...Object.keys(after.uncomparable_by_reason), ...Object.keys(before.uncomparable_by_reason)])) {
    const d = (after.uncomparable_by_reason[k] ?? 0) - (before.uncomparable_by_reason[k] ?? 0);
    if (d) reasons[k] = d;
  }
  return { comparable: after.comparable - before.comparable, unexplained_difference: after.unexplained_difference - before.unexplained_difference, uncomparable_by_reason: reasons };
}

/** The coverage verdict: a fail while no one-shot put was compared, or when a compared put differed. */
export function oneshotCoverageVerdict(puts: number, delta: WriteTally): { ok: boolean; coverage: number; message: string } {
  const coverage = puts > 0 ? delta.comparable / puts : 0;
  const reasons = Object.entries(delta.uncomparable_by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const line = `${delta.comparable} of ${puts} one-shot puts compared (coverage ${coverage.toFixed(2)}), ${delta.unexplained_difference} unexplained differences, uncomparable: ${reasons}`;
  if (delta.comparable <= 0) return { ok: false, coverage, message: `coverage 0: ${line}` };
  if (delta.unexplained_difference > 0) return { ok: false, coverage, message: `a compared put differed: ${line}` };
  return { ok: true, coverage, message: line };
}

const oneshotPage = (title: string, body: string) => `---\ntitle: ${title}\n---\n# ${title}\n\n${body}\n`;

/** The environment for a CLI process on a throwaway home: no model provider keys, its own HOME and GBRAIN_HOME. */
function cliEnv(home: string, addonPath: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/_API_KEY$|_BASE_URL$|^DATABASE_URL$|^GBRAIN_DATABASE_URL$|^GBRAIN_SOURCE$/.test(k)) env[k] = v;
  return { ...env, HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: addonPath };
}

export const oneshotPutCoverageCheck: SwapCheck = {
  id: 'oneshot-put-coverage',
  title: 'one-shot gbrain put saves are compared with the Rust shadow on Postgres (coverage above 0)',
  needsAddon: true,
  async run(ctx, record) {
    const base = process.env.LIFECYCLE_PG_URL?.trim();
    if (!base) { record({ step: 'Postgres', status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: 'LIFECYCLE_PG_URL names no Postgres, so this check did not run' }); return; }
    const database = `gbrain_eval_oneshot_${process.pid}_${Date.now()}`;
    const url = new URL(base); url.pathname = `/${database}`;
    const home = join(ctx.scratch, 'oneshot-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = cliEnv(home, ctx.addonPath!);
    const cli = (args: string[], input?: string) => {
      const r = Bun.spawnSync(['bun', '--no-env-file', join(ctx.gut.root, 'src', 'cli.ts'), ...args], { cwd: ctx.gut.root, env, stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });
      return { rc: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const must = (args: string[], input?: string) => {
      const r = cli(args, input);
      if (r.rc !== 0) throw new Error(`gbrain ${args.slice(0, 3).join(' ')} exited ${r.rc}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
      return r;
    };
    const status = () => JSON.parse(must(['engine', 'shadow', 'status', '--json']).stdout) as Record<string, any>;
    const tally = (): WriteTally => {
      const w = status().write_comparisons ?? {};
      return { comparable: w.comparable ?? 0, unexplained_difference: w.unexplained_difference ?? 0, uncomparable_by_reason: w.uncomparable_by_reason ?? {} };
    };
    const admin = new Bun.SQL(base, { max: 1 });
    let started = false;
    try {
      await admin.unsafe(`CREATE DATABASE ${database}`);
      const control = await step(KIND, record, 'control: a Postgres brain starts the Rust shadow at write rate 1', async () => {
        must(['init', '--url', url.toString(), '--no-embedding', '--non-interactive', '--db-only']);
        must(['engine', 'shadow', 'seed']);
        const plan = cli(['engine', 'shadow', 'start', '--plan', '--write-sample-rate', '1']);
        const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
        expectThat(!!hash, `shadow start --plan printed no plan hash: ${(plan.stdout + plan.stderr).trim().slice(-300)}`);
        must(['engine', 'shadow', 'start', '--yes', '--expect', hash!, '--write-sample-rate', '1']);
        started = true;
        const s = status();
        return { step: 'control: a Postgres brain starts the Rust shadow at write rate 1', status: 'pass', detail: `shadow ${typeof s.state === 'string' ? s.state : JSON.stringify(s.state ?? 'started').slice(0, 160)}, write sample rate ${s.write_comparisons?.sample_rate ?? '?'}` };
      });
      if (control.status !== 'pass') return;
      const dir = String(status().directory);
      const settled = async () => {
        const until = Date.now() + 60_000;
        const owed = () => existsSync(dir) ? readdirSync(dir).sort().filter(f => f.startsWith('write-owed.') || f.startsWith('write-pending.')) : [];
        while (Date.now() < until) {
          if (!owed().length && !(status().write_comparisons?.in_flight ?? []).length) return;
          await Bun.sleep(250);
        }
        throw new Error(`the shadow child did not settle within 60 s: ${owed().join(', ')}`);
      };
      await step(KIND, record, `${ONESHOT_PUTS} one-shot gbrain put processes of pages with no links are compared`, async () => {
        const before = tally();
        for (let i = 0; i < ONESHOT_PUTS; i++) {
          must(['put', `notes/oneshot-${i}`], oneshotPage(`One-shot ${i}`, `Plain page number ${i} about the harbour survey.`));
          await settled();
        }
        const verdict = oneshotCoverageVerdict(ONESHOT_PUTS, tallyDelta(tally(), before));
        expectThat(verdict.ok, verdict.message);
        return { step: `${ONESHOT_PUTS} one-shot gbrain put processes of pages with no links are compared`, status: 'pass', detail: verdict.message };
      });
    } finally {
      if (started) cli(['engine', 'shadow', 'stop', '--delete']);
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
      await admin.close();
    }
  },
};

// ─── shared: a throwaway Postgres brain driven through the gbrain CLI ─────────────────────────────────────────────

interface PgBrain {
  url: string;
  home: string;
  cli(args: string[], input?: string): { rc: number | null; stdout: string; stderr: string };
  must(args: string[], input?: string): { rc: number | null; stdout: string; stderr: string };
  sql: InstanceType<typeof Bun.SQL>;
}

/**
 * Runs `body` on a new Postgres database initialised as a gbrain brain by `gbrain init`, in a throwaway home, and
 * drops the database afterwards. Records engine_not_supported_by_runner when LIFECYCLE_PG_URL names no Postgres.
 */
async function withPgBrain(ctx: SwapContext, record: (s: EdgeStep) => void, tag: string, body: (b: PgBrain) => Promise<void>): Promise<void> {
  const base = process.env.LIFECYCLE_PG_URL?.trim();
  if (!base) { record({ step: 'Postgres', status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: 'LIFECYCLE_PG_URL names no Postgres, so this check did not run' }); return; }
  const database = `gbrain_eval_${tag}_${process.pid}_${Date.now()}`;
  const url = new URL(base); url.pathname = `/${database}`;
  const home = join(ctx.scratch, `${tag}-home`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = cliEnv(home, ctx.addonPath!);
  const cli = (args: string[], input?: string) => {
    const r = Bun.spawnSync(['bun', '--no-env-file', join(ctx.gut.root, 'src', 'cli.ts'), ...args], { cwd: ctx.gut.root, env, stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });
    return { rc: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
  const must = (args: string[], input?: string) => {
    const r = cli(args, input);
    if (r.rc !== 0) throw new Error(`gbrain ${args.slice(0, 3).join(' ')} exited ${r.rc}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return r;
  };
  const admin = new Bun.SQL(base, { max: 1 });
  let sql: InstanceType<typeof Bun.SQL> | null = null;
  try {
    await admin.unsafe(`CREATE DATABASE ${database}`);
    sql = new Bun.SQL(url.toString(), { max: 1 });
    await body({ url: url.toString(), home, cli, must, sql });
  } finally {
    await sql?.close().catch(() => undefined);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
    await admin.close();
  }
}

/** The shadow directory `gbrain engine shadow seed` made in a home: the one directory under .gbrain/shadow/ with a seed.json. */
function shadowDirOf(home: string): string {
  const root = join(home, '.gbrain', 'shadow');
  const dirs = existsSync(root) ? readdirSync(root).sort().map(d => join(root, d)).filter(d => existsSync(join(d, 'seed.json'))) : [];
  if (dirs.length !== 1) throw new Error(`expected one seeded shadow directory under ${root}, found ${dirs.length}`);
  return dirs[0]!;
}

// ─── exact JSON numbers ─────────────────────────────────────────────────────────────────────────────────────────────

/** Frontmatter numbers whose digits a double cannot keep, as a jsonb literal, and the text Postgres prints for each. */
export const EXACT_NUMBERS_LITERAL = '{"price":1.50,"big":98765432109876543210,"sci":1e2}';
export const EXACT_NUMBER_TEXTS: ReadonlyArray<{ key: string; literal: string; text: string }> = [
  { key: 'price', literal: '1.50', text: '1.50' },
  { key: 'big', literal: '98765432109876543210', text: '98765432109876543210' },
  { key: 'sci', literal: '1e2', text: '100' },
];
const EXACT_SLUG = 'notes/exact-numbers';

/** What one engine prints for the page: its export byte count and, where the engine has the member, which number texts a purge scan of its versions finds. */
export interface NumberObservation { bytes: number | null; needles: Record<string, boolean> | null }

/** The differences between what an engine printed and what Postgres printed; empty when they agree. */
export function numberMismatches(got: NumberObservation, want: NumberObservation): string[] {
  const out: string[] = [];
  if (got.bytes !== want.bytes) out.push(`export bytes ${got.bytes} where Postgres counts ${want.bytes}`);
  if (got.needles && want.needles) {
    for (const [text, hit] of Object.entries(want.needles)) if (got.needles[text] !== hit) out.push(`a purge scan for "${text}" ${got.needles[text] ? 'finds' : 'misses'} the version Postgres ${hit ? 'finds' : 'misses'}`);
  }
  return out;
}

type ObservableEngine = {
  listExportPageKeys(q: { afterId: string; sourceId: string | null; type: string | null; slugPrefix: string | null }): Promise<Array<{ slug: string; bytes: number | string }>>;
  listPurgeVersionBodies?: (q: { sourceId: string; pageIds: number[]; after: number; needle: string; escaped: string }) => Promise<Array<{ slug: string; metadata: boolean }>>;
};

async function observeNumbers(engine: ObservableEngine): Promise<NumberObservation> {
  const keys = await engine.listExportPageKeys({ afterId: '0', sourceId: 'default', type: null, slugPrefix: EXACT_SLUG });
  const key = keys.find(k => k.slug === EXACT_SLUG);
  let needles: Record<string, boolean> | null = null;
  if (typeof engine.listPurgeVersionBodies === 'function') {
    needles = {};
    for (const { text } of EXACT_NUMBER_TEXTS) {
      const rows = await engine.listPurgeVersionBodies({ sourceId: 'default', pageIds: [], after: 0, needle: text, escaped: text });
      needles[text] = rows.some(r => r.slug === EXACT_SLUG && r.metadata === true);
    }
  }
  return { bytes: key ? Number(key.bytes) : null, needles };
}

/** Stores the literal as the page's and its version's frontmatter by SQL, as a jsonb value written by another client would be. */
const EXACT_UPDATE_PAGE = `UPDATE pages SET frontmatter = frontmatter || '${EXACT_NUMBERS_LITERAL}'::jsonb WHERE slug = '${EXACT_SLUG}'`;
const EXACT_UPDATE_VERSIONS = `UPDATE page_versions SET frontmatter = frontmatter || '${EXACT_NUMBERS_LITERAL}'::jsonb WHERE page_id = (SELECT id FROM pages WHERE slug = '${EXACT_SLUG}')`;
const EXACT_READ_TEXT = `SELECT frontmatter::text AS t FROM pages WHERE slug = '${EXACT_SLUG}'`;

export const exactJsonNumbersCheck: SwapCheck = {
  id: 'exact-json-numbers',
  title: 'frontmatter numbers 1.50, 1e2 and a 20-digit integer keep the digits Postgres stored, on PGLite, Postgres and the Rust shadow seed',
  needsAddon: true,
  async run(ctx, record) {
    const want = EXACT_NUMBER_TEXTS.map(n => n.text);
    const printsDigits = (text: string) => want.filter(t => !new RegExp(`(^|[^0-9.])${t.replace('.', '\\.')}([^0-9]|$)`).test(text));
    const control = await step(KIND, record, 'control: PGLite keeps the digits of a jsonb literal written by SQL', async () => {
      const pg = await openEvalEngine({ gut: ctx.gut, kind: 'pglite' });
      try {
        await pg.engine.putPage(EXACT_SLUG, { type: 'note', title: 'Exact numbers', compiled_truth: 'Prices and counts.', timeline: '' } as never);
        await pg.engine.createVersion(EXACT_SLUG);
        await pg.engine.executeRaw(EXACT_UPDATE_PAGE);
        await pg.engine.executeRaw(EXACT_UPDATE_VERSIONS);
        const [row] = await pg.engine.executeRaw<{ t: string }>(EXACT_READ_TEXT);
        const lost = printsDigits(row?.t ?? '');
        expectThat(lost.length === 0, `PGLite printed ${row?.t} and lost ${lost.join(', ')}`);
        const o = await observeNumbers(pg.engine as unknown as ObservableEngine);
        return { step: 'control: PGLite keeps the digits of a jsonb literal written by SQL', status: 'pass', detail: `frontmatter::text ${row!.t}; export bytes ${o.bytes}; purge scan ${o.needles ? JSON.stringify(o.needles) : 'member not in this build'}` };
      } finally { await pg.engine.disconnect(); }
    });
    if (control.status !== 'pass') return;
    await withPgBrain(ctx, record, 'exactnum', async (b) => {
      let pgSeen: NumberObservation | null = null;
      const pgStep = await step(KIND, record, 'Postgres keeps the digits, and its export and purge reads print them', async () => {
        b.must(['init', '--url', b.url, '--no-embedding', '--non-interactive', '--db-only']);
        b.must(['put', EXACT_SLUG], '---\ntitle: Exact numbers\n---\n# Exact numbers\n\nPrices and counts.\n');
        const pg = await openEvalEngine({ gut: ctx.gut, kind: 'postgres', databaseUrl: b.url, poolSize: 2, initSchema: false });
        let row: { t: string } | undefined;
        try {
          await pg.engine.createVersion(EXACT_SLUG);
          await b.sql.unsafe(EXACT_UPDATE_PAGE);
          await b.sql.unsafe(EXACT_UPDATE_VERSIONS);
          [row] = await b.sql.unsafe(EXACT_READ_TEXT) as Array<{ t: string }>;
          const lost = printsDigits(row?.t ?? '');
          expectThat(lost.length === 0, `Postgres printed ${row?.t} and lost ${lost.join(', ')}`);
          pgSeen = await observeNumbers(pg.engine as unknown as ObservableEngine);
        } finally { await pg.engine.disconnect(); }
        expectThat(pgSeen.bytes !== null, 'the Postgres export listed no key for the page');
        if (pgSeen.needles) expectThat(Object.values(pgSeen.needles).every(Boolean), `a Postgres purge scan missed a number it stored: ${JSON.stringify(pgSeen.needles)}`);
        return { step: 'Postgres keeps the digits, and its export and purge reads print them', status: 'pass', detail: `frontmatter::text ${row!.t}; export bytes ${pgSeen.bytes}; purge scan ${pgSeen.needles ? JSON.stringify(pgSeen.needles) : 'member not in this build'}` };
      });
      if (pgStep.status !== 'pass' || !pgSeen) return;
      await step(KIND, record, 'the Rust store seeded from that Postgres brain prints the same digits (export bytes, purge scan)', async () => {
        b.must(['engine', 'shadow', 'seed']);
        const store = join(shadowDirOf(b.home), 'store');
        const rust = await openEvalEngine({ gut: ctx.gut, kind: 'rust', databasePath: store, initSchema: false });
        let got: NumberObservation;
        try { got = await observeNumbers(rust.engine as unknown as ObservableEngine); } finally { await rust.engine.disconnect(); }
        const off = numberMismatches(got, pgSeen!);
        expectThat(off.length === 0, `the seeded Rust store printed other digits than Postgres: ${off.join('; ')}`);
        return { step: 'the Rust store seeded from that Postgres brain prints the same digits (export bytes, purge scan)', status: 'pass', detail: `export bytes ${got.bytes} (Postgres ${pgSeen!.bytes}); purge scan ${got.needles ? JSON.stringify(got.needles) : 'member not in this build'}` };
      });
    });
  },
};

// ─── a failed shadow ledger write is a fault ────────────────────────────────────────────────────────────────────────

/** The number of reads a ledger check makes while the day's ledger file cannot be written; each `gbrain search` is one compared read. */
export const LEDGER_BLOCKED_READS = 3;

/** Counts lines in the shadow faults file (0 when it is missing). */
export function faultLines(dir: string): string[] {
  const f = join(dir, 'faults.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(l => l.trim() !== '') : [];
}

/** Ledger rows on disk in a shadow directory (day files only). */
export function ledgerRowCount(dir: string): number {
  const d = join(dir, 'ledger');
  if (!existsSync(d)) return 0;
  let n = 0;
  for (const f of readdirSync(d).sort()) {
    const p = join(d, f);
    if (f.endsWith('.jsonl') && statSync(p).isFile()) n += readFileSync(p, 'utf8').split('\n').filter(l => l.trim() !== '').length;
  }
  return n;
}

export const ledgerFaultCheck: SwapCheck = {
  id: 'ledger-append-fault',
  title: 'a shadow ledger write that fails is recorded as a fault, and swap readiness does not stay clean',
  needsAddon: true,
  async run(ctx, record) {
    const { evaluateReadiness } = await ctx.load<{ evaluateReadiness: Evaluate }>('src/core/engine-swap/readiness.ts');
    await withPgBrain(ctx, record, 'ledgerfault', async (b) => {
      const status = () => JSON.parse(b.must(['engine', 'shadow', 'status', '--json']).stdout) as Record<string, any>;
      let started = false;
      try {
        let dir = '';
        const control = await step(KIND, record, 'control: with the shadow on, one compared read writes one ledger row', async () => {
          b.must(['init', '--url', b.url, '--no-embedding', '--non-interactive', '--db-only']);
          b.must(['put', 'notes/ledger-probe'], '---\ntitle: Ledger probe\n---\n# Ledger probe\n\nThe probe page mentions the harbour survey.\n');
          b.must(['engine', 'shadow', 'seed']);
          const plan = b.cli(['engine', 'shadow', 'start', '--plan', '--sample-rate', '1']);
          const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
          expectThat(!!hash, `shadow start --plan printed no plan hash: ${(plan.stdout + plan.stderr).trim().slice(-300)}`);
          b.must(['engine', 'shadow', 'start', '--yes', '--expect', hash!, '--sample-rate', '1']);
          started = true;
          dir = String(status().directory);
          const before = ledgerRowCount(dir);
          b.must(['search', 'harbour']);
          const rows = ledgerRowCount(dir) - before;
          expectThat(rows >= 1, `a compared read wrote ${rows} ledger rows, so this build records reads elsewhere and a blocked ledger proves nothing`);
          return { step: 'control: with the shadow on, one compared read writes one ledger row', status: 'pass', detail: `${rows} ledger row(s); ${faultLines(dir).length} fault line(s)` };
        });
        if (control.status !== 'pass') return;
        await step(KIND, record, `the day's ledger file cannot be written (a directory stands for a full disk): ${LEDGER_BLOCKED_READS} compared reads leave a fault`, async () => {
          const day = new Date().toISOString().slice(0, 10);
          const file = join(dir, 'ledger', `${day}.jsonl`);
          const kept = `${file}.kept`;
          if (existsSync(file)) renameSync(file, kept);
          mkdirSync(file, { recursive: true });
          const faultsBefore = faultLines(dir).length;
          const s0 = status();
          const childFaultsBefore = Number(s0.child?.faults ?? 0);
          try {
            for (let i = 0; i < LEDGER_BLOCKED_READS; i++) b.must(['search', 'harbour']);
          } finally {
            rmSync(file, { recursive: true, force: true });
            if (existsSync(kept)) renameSync(kept, file);
          }
          const doc = status();
          const newFaults = faultLines(dir).slice(faultsBefore);
          const childFaults = Number(doc.child?.faults ?? 0) - childFaultsBefore;
          // gbrain's own evaluator, on the real status document and on a READY fixture that takes this brain's child counters.
          const real = evaluateReadiness(doc, new Date());
          const c9 = real.criteria.find(c => c.n === 9);
          const fixture = readyStatus(); fixture.child = { ...(fixture.child ?? {}), ...(doc.child ?? {}) };
          const spliced = evaluateReadiness(fixture, READINESS_NOW);
          const seen = `${newFaults.length} new fault line(s), child faults +${childFaults}; criterion 9 on the real status: ${c9?.state ?? 'absent'}; a READY fixture with this brain's child counters: ${spliced.verdict}`;
          expectThat(newFaults.length > 0 || childFaults > 0, `${LEDGER_BLOCKED_READS} compared reads could not be written to the ledger and no fault was recorded (${seen})`);
          expectThat(c9?.state !== 'pass', `criterion 9 (no panics or child faults) passes after ledger rows were lost (${seen})`);
          expectThat(spliced.verdict !== 'READY', `a status that is READY except for this brain's counters stays READY after ledger rows were lost (${seen})`);
          return { step: `the day's ledger file cannot be written (a directory stands for a full disk): ${LEDGER_BLOCKED_READS} compared reads leave a fault`, status: 'pass', detail: seen };
        });
      } finally {
        if (started) b.cli(['engine', 'shadow', 'stop', '--delete']);
      }
    });
  },
};

// ─── save pause on a 10k-page brain ─────────────────────────────────────────────────────────────────────────────────

export const SAVE_PAUSE = { pages: 10_000, saves: 210, slowMs: 500 } as const;

/** Invented page `i`: a title and three paragraphs of words from a 20,000-word made-up vocabulary, so pages share terms. */
export function pausePage(i: number): string {
  let x = (i * 2654435761) >>> 0;
  const word = () => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return `w${(x >>> 8) % 20_000}`; };
  const para = () => Array.from({ length: 120 }, word).join(' ');
  return `---\ntype: note\ntitle: Pause page ${i}\n---\n\n${para()}\n\n${para()}\n\n${para()}\n`;
}

export function latencySummary(ms: readonly number[], slowMs: number): { n: number; slow: number; share_slow: number; p50: number; p99: number; max: number } {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]! : 0;
  const slow = s.filter(v => v > slowMs).length;
  return { n: s.length, slow, share_slow: s.length ? slow / s.length : 0, p50: at(0.5), p99: at(0.99), max: s.length ? s[s.length - 1]! : 0 };
}

export const savePause10kCheck: SwapCheck = {
  id: 'save-pause-10k',
  title: `on a ${SAVE_PAUSE.pages}-page Rust brain, no single save takes over ${SAVE_PAUSE.slowMs / 1000} s (threshold proposed, not agreed)`,
  needsAddon: true,
  slow: true,
  async run(ctx, record) {
    const addon = await loadAddon(ctx);
    const { openRustEngine } = await ctx.load<any>('src/core/rust-engine.ts');
    const { importFromContent } = await ctx.load<any>('src/core/import-file.ts');
    const brain = makeRustHome(join(ctx.scratch, 'pause-home'));
    const engine = openRustEngine({ addon, databasePath: brain });
    await engine.connect({ engine: 'rust', database_path: brain });
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      const { log, error, warn } = console; console.log = console.error = console.warn = () => {};
      try { return await fn(); } finally { Object.assign(console, { log, error, warn }); }
    };
    try {
      const seeded = await step(KIND, record, `control: the brain holds ${SAVE_PAUSE.pages} pages`, async () => {
        const t0 = Date.now();
        await quiet(async () => {
          for (let i = 0; i < SAVE_PAUSE.pages; i++) {
            const r = await importFromContent(engine, `pause/page-${i}`, pausePage(i), { noEmbed: true });
            if (r.status === 'error') throw new Error(`seeding pause/page-${i} failed: ${r.error}`);
          }
        });
        const stats = await engine.getStats();
        expectThat(Number(stats.page_count) >= SAVE_PAUSE.pages, `the brain holds ${stats.page_count} pages, not ${SAVE_PAUSE.pages}`);
        return { step: `control: the brain holds ${SAVE_PAUSE.pages} pages`, status: 'pass', detail: `${stats.page_count} pages, ${stats.chunk_count} chunks, seeded in ${Math.round((Date.now() - t0) / 1000)} s` };
      });
      if (seeded.status !== 'pass') return;
      await step(KIND, record, `${SAVE_PAUSE.saves} single saves: share over ${SAVE_PAUSE.slowMs} ms (proposed threshold: none)`, async () => {
        const ms: number[] = [];
        await quiet(async () => {
          for (let i = 0; i < SAVE_PAUSE.saves; i++) {
            const t = performance.now();
            const r = await importFromContent(engine, `pause/new-${i}`, pausePage(SAVE_PAUSE.pages + i), { noEmbed: true });
            ms.push(performance.now() - t);
            if (r.status === 'error') throw new Error(`save pause/new-${i} failed: ${r.error}`);
          }
        });
        const l = latencySummary(ms, SAVE_PAUSE.slowMs);
        const line = `${l.slow} of ${l.n} saves over ${SAVE_PAUSE.slowMs} ms (share ${l.share_slow.toFixed(3)}); p50 ${l.p50.toFixed(1)} ms, p99 ${l.p99.toFixed(1)} ms, max ${l.max.toFixed(1)} ms`;
        expectThat(l.slow === 0, `${line} (fails the proposed threshold of no save over ${SAVE_PAUSE.slowMs} ms)`);
        return { step: `${SAVE_PAUSE.saves} single saves: share over ${SAVE_PAUSE.slowMs} ms (proposed threshold: none)`, status: 'pass', detail: line };
      });
    } finally { await engine.disconnect(); }
  },
};

export const SWAP_CHECKS: readonly SwapCheck[] = [addonMatchesBuildCheck, backupRoundtripCheck, olderFormatRestoreCheck, zeroRowReadinessCheck, oneshotPutCoverageCheck, exactJsonNumbersCheck, ledgerFaultCheck, savePause10kCheck];

export async function runSwapChecks(ctx: SwapContext, checks: readonly SwapCheck[]): Promise<EdgeCheckResult[]> {
  const results: EdgeCheckResult[] = [];
  for (const check of checks) {
    const steps: EdgeStep[] = [];
    const t0 = Date.now();
    if (check.needsAddon && !ctx.addonPath) {
      steps.push({ step: 'Rust addon', status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: 'GBRAIN_RUST_ENGINE_ADDON names no addon, so this Rust check did not run' });
    } else {
      try { await check.run(ctx, s => steps.push(s)); }
      catch (e) { steps.push({ step: 'harness', status: 'fail', detail: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 400) }); }
    }
    results.push({ id: check.id, title: check.title, engine: KIND, status: checkStatus(steps), ms: Date.now() - t0, steps });
  }
  return results;
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf('--reopen-child');
  if (at >= 0) return reopenChild(argv.slice(at + 1));
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const only = flag('--only')?.split(',');
  const checks = only ? SWAP_CHECKS.filter(c => only.includes(c.id)) : SWAP_CHECKS.filter(c => !c.slow);
  if (checks.length === 0) throw new Error(`--only matched no check; known: ${SWAP_CHECKS.map(c => c.id).join(', ')}`);
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const addonPath = process.env.GBRAIN_RUST_ENGINE_ADDON?.trim() || null;
  if (addonPath && !existsSync(addonPath)) throw new Error(`GBRAIN_RUST_ENGINE_ADDON names ${addonPath}, which does not exist`);
  const scratch = mkdtempSync(join(process.env.GBRAIN_EVAL_SCRATCH ?? tmpdir(), 'rust-swap-checks-'));
  let results: EdgeCheckResult[];
  try {
    results = await runSwapChecks({ gut, load: p => importGbrain(gut, p), addonPath, scratch }, checks);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const commit = gut.overlay?.build.commit ?? `pinned ${gut.version}`;
  const addonSha = addonPath ? createHash('sha256').update(readFileSync(addonPath)).digest('hex') : null;
  console.log(`gbrain ${gut.version} (${commit}), Rust addon ${addonSha ?? 'none'}`);
  console.log(renderEdgeResults(results));
  const out = flag('--json');
  if (out) writeFileSync(out, JSON.stringify({ gbrain: { version: gut.version, commit, ref: gut.overlay?.ref ?? null }, rust_addon_sha256: addonSha, results }, null, 2) + '\n');
  return exitCodeFor(results);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => process.exit(code), e => {
    console.error(`rust swap checks: harness error: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ')}`);
    process.exit(3);
  });
}

#!/usr/bin/env bun
/**
 * Read-only Postgres Markdown export for the live-recall grep+read baseline arm.
 *
 * Exports only remote-accessible pages from the reader's source (default `default`)
 * through a guarded read-only Postgres connection (`default_transaction_read_only = on`)
 * into a confined `0700` temporary directory (`umask 077`), stripping R60 signed URLs
 * before any byte touches disk. Never reads `/data/brain` or runs `git`.
 *
 *   bun eval/runner/live-recall/grep-export.ts --dry-run-export (--fixture | --gbrain <checkout>@<commit> [--database-url-env LIVE_RECALL_DATABASE_URL])
 *     [--export-root /data/tmp] [--max-export-bytes 20GiB] [--max-disk-usage-pct 80] [--out <dry-run.json>]
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { ABORT_CODES, LiveRecallAbort, checkSchema, installGuards, openPostgresBrain, verifyReadOnly, type GuardCounters } from './brain.ts';
import { buildFixtureBrain } from './run.ts';

export const DEFAULT_MAX_EXPORT_BYTES = 20 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_DISK_USAGE_PCT = 80;
export const DEFAULT_WINTERMUTE_EXPORT_ROOT = '/data/tmp';
export const EXPORT_DIR_PREFIX = 'live-recall-grep-';
export const REDACTED_SIGNED_URL = '[REDACTED_SIGNED_URL]';
export const EXPORT_BATCH_SIZE = 500;
const DISK_CHECK_INTERVAL_FILES = 100;
const DISK_CHECK_INTERVAL_BYTES = 16 * 1024 * 1024;

// ─── R60 signed-URL hygiene ───────────────────────────────────────────────────────────────────────────────────────

const SIGNED_QUERY_PARAMS = new Set([
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-amz-algorithm',
  'x-amz-signedheaders',
  'awsaccesskeyid',
  'x-goog-signature',
  'x-goog-credential',
  'x-goog-algorithm',
  'googleaccessid',
  'key-pair-id',
  'signature',
  'sig',
  'token',
  'access_token',
  'auth_token',
  'id_token',
  'signed_token',
  'upload_token',
  'download_token',
  'session_token',
  'refresh_token',
  'x-token',
  'api_key',
  'apikey',
  'client_secret',
  'hmac',
  'pub_secret',
]);

const SUPABASE_SIGNED_PATH = /\/storage\/v1\/(?:object|render\/image)\/sign\//i;
const URL_START_RE = /(?:https?:\/\/|\/storage\/v1\/(?:object|render\/image)\/sign\/)/gi;

function isUrlBoundary(ch: string): boolean {
  return ch === '' || /[\s<>"'`\]\}]/.test(ch);
}

function scanUrlEnd(text: string, start: number): number {
  let i = start;
  let openParens = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (isUrlBoundary(ch)) break;
    if (ch === '(') {
      openParens++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (openParens === 0) break;
      openParens--;
      i++;
      continue;
    }
    i++;
  }
  while (i > start && /[.,;:]/.test(text[i - 1]!)) i--;
  return i;
}

function isSignedOrCredentialedUrl(rawUrl: string): boolean {
  if (SUPABASE_SIGNED_PATH.test(rawUrl)) return true;
  const normalized = rawUrl.replace(/&amp;/gi, '&');
  let parsed: URL;
  try {
    parsed = new URL(normalized.startsWith('/') ? 'https://placeholder.local' + normalized : normalized);
  } catch {
    return /(?:[?&](?:x-amz-signature|x-goog-signature|signature|sig|token|access_token|awsaccesskeyid|key-pair-id)=)/i.test(normalized);
  }
  if (parsed.password.length > 0) return true;
  const keys = new Set<string>();
  for (const [k] of parsed.searchParams.entries()) keys.add(k.toLowerCase());
  for (const k of keys) {
    if (SIGNED_QUERY_PARAMS.has(k)) return true;
  }
  if (keys.has('ex') && keys.has('hm')) return true;
  if (keys.has('policy') && (keys.has('expires') || keys.has('signature') || keys.has('key-pair-id'))) return true;
  if (parsed.hostname.toLowerCase() === 'files.slack.com' && keys.has('t')) return true;
  return false;
}

/**
 * R60 signed-URL hygiene: replace query-signed storage and presigned URLs
 * (S3/R2/GCS/Supabase/Azure SAS/CloudFront/Discord/Slack/token-bearing URLs)
 * with `[REDACTED_SIGNED_URL]` before writing Markdown to disk.
 */
export function stripSignedUrls(text: string): { text: string; redactedCount: number } {
  if (!text) return { text, redactedCount: 0 };
  let out = '';
  let cursor = 0;
  let redactedCount = 0;
  URL_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_START_RE.exec(text)) !== null) {
    const start = match.index;
    if (start < cursor) continue;
    // Skip a relative /storage/v1/... match when immediately preceded by scheme/host characters.
    if (match[0].startsWith('/') && start > 0 && /[A-Za-z0-9._~-]/.test(text[start - 1]!)) continue;
    const end = scanUrlEnd(text, start);
    const candidate = text.slice(start, end);
    if (isSignedOrCredentialedUrl(candidate)) {
      out += text.slice(cursor, start) + REDACTED_SIGNED_URL;
      cursor = end;
      redactedCount++;
      URL_START_RE.lastIndex = end;
    } else {
      URL_START_RE.lastIndex = end;
    }
  }
  if (redactedCount === 0) return { text, redactedCount: 0 };
  out += text.slice(cursor);
  return { text: out, redactedCount };
}

// ─── Paths, permissions and disk checks ───────────────────────────────────────────────────────────────────────────

export function parseByteLimit(raw: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?\s*$/i.exec(raw);
  if (!m) return Number.NaN;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'b').toLowerCase();
  const mult: Record<string, number> = {
    b: 1,
    k: 1024, kb: 1000, kib: 1024,
    m: 1024 ** 2, mb: 1000 ** 2, mib: 1024 ** 2,
    g: 1024 ** 3, gb: 1000 ** 3, gib: 1024 ** 3,
    t: 1024 ** 4, tb: 1000 ** 4, tib: 1024 ** 4,
  };
  return Math.floor(n * (mult[unit] ?? Number.NaN));
}

export function defaultExportRoot(): string {
  try {
    if (existsSync(DEFAULT_WINTERMUTE_EXPORT_ROOT) && statSync(DEFAULT_WINTERMUTE_EXPORT_ROOT).isDirectory()) {
      return DEFAULT_WINTERMUTE_EXPORT_ROOT;
    }
  } catch {
    // Fall back to os.tmpdir() when /data/tmp is absent or unreadable.
  }
  return tmpdir();
}

export function slugToRelativeMdPath(slug: string): string {
  if (typeof slug !== 'string' || slug.length === 0 || slug.length > 512) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug is empty or too long');
  }
  if (/[\0\x00-\x1f\x7f\\]/.test(slug) || slug.startsWith('/') || slug.endsWith('/')) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug contains control characters, backslashes or leading/trailing slash');
  }
  const parts = slug.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'page slug contains empty or traversal path segment');
  }
  return slug + '.md';
}

export function filesystemUsagePct(dir: string): number {
  let target = resolve(dir);
  while (!existsSync(target)) {
    const parent = dirname(target);
    if (parent === target) break;
    target = parent;
  }
  const st = statfsSync(target);
  const blocks = Number(st.blocks);
  const bfree = Number(st.bfree);
  const bavail = Number(st.bavail);
  const used = blocks - bfree;
  const usable = used + bavail;
  if (!Number.isFinite(usable) || usable <= 0) return 100;
  return (used / usable) * 100;
}

export function assertDiskUsageWithinCap(
  dir: string,
  maxDiskUsagePct = DEFAULT_MAX_DISK_USAGE_PCT,
  measure: (dir: string) => number = filesystemUsagePct,
): number {
  let pct: number;
  try {
    pct = measure(dir);
  } catch {
    throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'could not determine filesystem usage for export root');
  }
  if (!Number.isFinite(pct) || pct > maxDiskUsagePct) {
    throw new LiveRecallAbort(
      'LR_DISK_USAGE_CAP',
      'filesystem usage ' + (Number.isFinite(pct) ? pct.toFixed(1) + '%' : 'unknown') + ' exceeds ' + maxDiskUsagePct + '% limit',
    );
  }
  return pct;
}

export function deleteAndVerifyExportDir(dir: string): boolean {
  rmSync(dir, { recursive: true, force: true });
  try {
    lstatSync(dir);
    throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'export directory still exists after deletion');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    throw e;
  }
}

export interface ConfinedExportDir {
  readonly dir: string;
  readonly rootReal: string;
  cleanup(): boolean;
  isDeleted(): boolean;
}

/**
 * Create a mode-0700 temporary directory under exportRoot with umask 077 and
 * register EXIT/SIGINT/SIGTERM cleanup traps. Call cleanup() in finally to
 * delete the directory, disarm traps and verify deletion.
 */
export function createConfinedExportDir(exportRoot: string = defaultExportRoot()): ConfinedExportDir {
  const prevUmask = process.umask(0o077);
  let dir = '';
  try {
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(exportRoot, EXPORT_DIR_PREFIX));
    chmodSync(dir, 0o700);
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      rmSync(dir, { recursive: true, force: true });
      throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'created export directory did not hold mode 0700');
    }
  } finally {
    process.umask(prevUmask);
  }
  const rootReal = realpathSync(dir);
  let deleted = false;
  let disarmed = false;

  const removeSync = () => {
    if (deleted) return;
    try {
      rmSync(dir, { recursive: true, force: true });
      deleted = true;
    } catch {
      // Best-effort in signal/exit handlers; explicit cleanup() verifies deletion.
    }
  };
  const onExit = () => removeSync();
  const onSigInt = () => {
    disarm();
    removeSync();
    process.exit(130);
  };
  const onSigTerm = () => {
    disarm();
    removeSync();
    process.exit(143);
  };
  const disarm = () => {
    if (disarmed) return;
    disarmed = true;
    process.off('exit', onExit);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  process.on('exit', onExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return {
    dir,
    rootReal,
    isDeleted: () => deleted,
    cleanup: () => {
      disarm();
      const ok = deleteAndVerifyExportDir(dir);
      deleted = ok;
      return ok;
    },
  };
}

// ─── Read-only SQL export ─────────────────────────────────────────────────────────────────────────────────────────

interface PageRow {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  title: string;
  compiled_truth: string | null;
  timeline: string | null;
  frontmatter: Record<string, unknown> | null;
  body_storage?: string | null;
}

export interface ExportStats {
  export_sha256: string;
  export_file_count: number;
  export_bytes: number;
  redacted_url_count: number;
  skipped_private_or_unsafe: number;
  disk_usage_pct: number;
  within_export_cap: boolean;
  within_disk_cap: boolean;
  max_export_bytes: number;
  max_disk_usage_pct: number;
  dry_run: boolean;
}

export interface ExportPagesOptions {
  gut: GbrainUnderTest;
  engine: any;
  sourceId?: string;
  exportRoot?: string;
  exportDir?: string;
  dryRun?: boolean;
  maxExportBytes?: number;
  maxDiskUsagePct?: number;
  batchSize?: number;
  diskUsagePct?: (dir: string) => number;
  onAfterFile?: (writtenFiles: number, totalBytes: number) => void;
}

function renderFallbackMarkdown(
  frontmatter: Record<string, unknown>,
  compiledTruth: string,
  timeline: string,
  meta: { slug: string; type: string; title: string; tags: string[] },
): string {
  const header: Record<string, unknown> = {
    slug: meta.slug,
    type: meta.type,
    title: meta.title,
    ...frontmatter,
  };
  if (meta.tags.length > 0) header.tags = meta.tags;
  const yamlLines = ['---'];
  for (const [k, v] of Object.entries(header)) {
    if (v === undefined) continue;
    yamlLines.push(k + ': ' + JSON.stringify(v));
  }
  yamlLines.push('---');
  const body = compiledTruth + (timeline ? '\n\n<!-- timeline -->\n\n' + timeline : '');
  return yamlLines.join('\n') + '\n\n' + body + '\n';
}

function ensureConfinedParentDir(rootReal: string, relFilePath: string): string {
  const absFile = resolve(rootReal, relFilePath);
  if (!absFile.startsWith(rootReal + sep)) {
    throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'resolved export path escaped export root');
  }
  const relDir = dirname(relFilePath);
  if (relDir !== '.') {
    let cur = rootReal;
    for (const seg of relDir.split('/')) {
      cur = join(cur, seg);
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new LiveRecallAbort('LR_EXPORT_UNSAFE_SLUG', 'non-directory or symlink component inside export root');
        }
      } else {
        mkdirSync(cur, { mode: 0o700 });
        chmodSync(cur, 0o700);
      }
    }
  }
  return absFile;
}

async function queryPageTags(engine: any, pageIds: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (pageIds.length === 0) return out;
  const rows = await engine.executeRaw(
    'SELECT page_id, tag FROM page_tags WHERE page_id = ANY($1::int[]) ORDER BY page_id ASC, tag ASC',
    [pageIds],
  ) as Array<{ page_id: number; tag: string }>;
  for (const r of rows) {
    const id = Number(r.page_id);
    const list = out.get(id) ?? [];
    if (typeof r.tag === 'string') list.push(r.tag);
    out.set(id, list);
  }
  return out;
}

/**
 * Stream remote-accessible pages from a guarded read-only Postgres/PGLite engine
 * using gbrain's exact remote visibility filter (privatePagesFilterFragment).
 *
 * When dryRun is true, measures exact file count, UTF-8 bytes, deterministic
 * sha256 and cap compliance without writing a single file to disk.
 */
export async function exportRemoteAccessiblePages(opts: ExportPagesOptions): Promise<ExportStats> {
  const sourceId = opts.sourceId ?? 'default';
  const dryRun = opts.dryRun === true;
  const maxExportBytes = opts.maxExportBytes ?? DEFAULT_MAX_EXPORT_BYTES;
  const maxDiskUsagePct = opts.maxDiskUsagePct ?? DEFAULT_MAX_DISK_USAGE_PCT;
  const batchSize = Math.max(1, Math.min(2000, Math.floor(opts.batchSize ?? EXPORT_BATCH_SIZE)));
  const measureDisk = opts.diskUsagePct ?? filesystemUsagePct;

  if (!Number.isFinite(maxExportBytes) || maxExportBytes <= 0) {
    throw new LiveRecallAbort('LR_EXPORT_CAP', 'max_export_bytes must be positive');
  }
  if (!Number.isFinite(maxDiskUsagePct) || maxDiskUsagePct <= 0 || maxDiskUsagePct > 100) {
    throw new LiveRecallAbort('LR_DISK_USAGE_CAP', 'max_disk_usage_pct must be between 1 and 100');
  }

  // Always re-verify read-only session before reading any row.
  await verifyReadOnly(opts.engine);

  const diskTarget = dryRun ? (opts.exportRoot ?? defaultExportRoot()) : (opts.exportDir ?? opts.exportRoot ?? defaultExportRoot());
  let diskPct: number;
  if (dryRun) {
    try {
      diskPct = measureDisk(diskTarget);
    } catch {
      diskPct = 100;
    }
  } else {
    diskPct = assertDiskUsageWithinCap(diskTarget, maxDiskUsagePct, measureDisk);
  }

  let rootReal = '';
  if (!dryRun) {
    if (!opts.exportDir) throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'exportDir is required when dryRun is false');
    const st = lstatSync(opts.exportDir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o777) !== 0o700) {
      throw new LiveRecallAbort('LR_EXPORT_CLEANUP', 'export directory must be a real mode-0700 directory');
    }
    rootReal = realpathSync(opts.exportDir);
  }

  const [visibility, remoteBody, fenceOverlay, quarantine, ingest, eligibilitySql, markdownMod] = await Promise.all([
    importGbrain<any>(opts.gut, 'src/core/search/private-visibility.ts'),
    importGbrain<any>(opts.gut, 'src/core/remote-body.ts').catch(() => null),
    importGbrain<any>(opts.gut, 'src/core/eligibility/fence-overlay.ts').catch(() => null),
    importGbrain<any>(opts.gut, 'src/core/quarantine.ts').catch(() => null),
    importGbrain<any>(opts.gut, 'src/core/page-body/ingest.ts').catch(() => null),
    importGbrain<any>(opts.gut, 'src/core/eligibility/sql.ts').catch(() => null),
    importGbrain<any>(opts.gut, 'src/core/markdown.ts').catch(() => null),
  ]);
  if (typeof visibility?.privatePagesFilterFragment !== 'function') {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'loaded gbrain lacks privatePagesFilterFragment');
  }
  if (
    typeof opts.engine?.readFenceOverlayRows === 'function' &&
    typeof fenceOverlay?.loadFenceChunkOverlay !== 'function' &&
    typeof fenceOverlay?.heldRowsForCaller !== 'function'
  ) {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'loaded gbrain lacks fence-overlay heldRowsForCaller/loadFenceChunkOverlay');
  }

  // Fail closed on relaxed remote privacy or disabled privacy aliases before reading any page row.
  const policyRelaxed = typeof visibility.readRemotePolicyNow === 'function'
    ? (await visibility.readRemotePolicyNow(opts.engine)).privacyRelaxed
    : (typeof visibility.remotePrivacyRelaxed === 'function' ? await visibility.remotePrivacyRelaxed(opts.engine) : false);
  if (policyRelaxed !== false) {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'search.remote_private_pages relaxes remote private-page visibility');
  }
  const aliasesKey = visibility.HONOR_ALIASES_KEY ?? 'visibility.honor_aliases';
  const aliasesVal = await opts.engine.getConfig(aliasesKey).then((v: unknown) => String(v ?? '').trim().toLowerCase(), () => 'unreadable');
  if (['false', '0', 'off', 'no', 'unreadable'].includes(aliasesVal)) {
    throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'visibility.honor_aliases is off or unreadable');
  }

  const runUnbound = <T>(fn: () => T): T =>
    typeof visibility.withoutCallerAccess === 'function' ? visibility.withoutCallerAccess(fn) : fn();

  const [colRows, tableCheck] = await Promise.all([
    opts.engine.executeRaw(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pages' AND column_name IN ('body_storage')",
    ) as Promise<Array<{ column_name: string }>>,
    opts.engine.executeRaw(
      "SELECT to_regclass('public.page_tags') IS NOT NULL AS has_tags, to_regclass('public.needs_rederive') IS NOT NULL AS has_rederive",
    ) as Promise<Array<{ has_tags: boolean; has_rederive: boolean }>>,
  ]);
  const hasBodyStorage = colRows.some(r => r.column_name === 'body_storage');
  const hasTags = tableCheck[0]?.has_tags === true;
  const hasRederive = tableCheck[0]?.has_rederive === true && typeof eligibilitySql?.rederiveHiddenSql === 'function';

  const visClause = runUnbound(() => String(visibility.privatePagesFilterFragment('p')));
  const rederiveClause = hasRederive ? ' AND ' + String(eligibilitySql.rederiveHiddenSql('pages', 'p')) : '';
  const bodyStorageCol = hasBodyStorage ? ', p.body_storage' : '';
  const batchSql =
    'SELECT p.id, p.source_id, p.slug, p.type, p.title, p.compiled_truth, p.timeline, p.frontmatter' +
    bodyStorageCol +
    ' FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (' +
    visClause +
    ')' +
    rederiveClause +
    ' AND (p.slug COLLATE "C", p.id) > ($2::text COLLATE "C", $3::bigint) ORDER BY p.slug COLLATE "C" ASC, p.id ASC LIMIT $4';

  const hash = createHash('sha256');
  let fileCount = 0;
  let totalBytes = 0;
  let redactedUrlCount = 0;
  let skippedPrivateOrUnsafe = 0;
  let lastSlug = '';
  let lastId = 0;
  let bytesSinceDiskCheck = 0;
  let filesSinceDiskCheck = 0;

  const prevUmask = dryRun ? null : process.umask(0o077);
  try {
    while (true) {
      const rows = (await opts.engine.executeRaw(batchSql, [sourceId, lastSlug, lastId, batchSize])) as PageRow[];
      if (rows.length === 0) break;
      const tagsById = hasTags ? await queryPageTags(opts.engine, rows.map(r => Number(r.id))) : new Map<number, string[]>();

      for (const row of rows) {
        lastSlug = String(row.slug);
        lastId = Number(row.id);
        const frontmatter = (row.frontmatter && typeof row.frontmatter === 'object' ? row.frontmatter : {}) as Record<string, unknown>;

        // Belt-and-suspenders JS visibility check matching gbrain's unbound remote caller.
        const isPriv = runUnbound(() =>
          (typeof visibility.isPrivatePage === 'function' && visibility.isPrivatePage({ type: row.type, frontmatter }) === true) ||
          (typeof visibility.isPrivatePageForCaller === 'function' && visibility.isPrivatePageForCaller({ type: row.type, frontmatter, source_id: row.source_id, slug: row.slug }) === true),
        );
        if (isPriv) {
          skippedPrivateOrUnsafe++;
          continue;
        }

        const relPath = slugToRelativeMdPath(lastSlug);
        let compiledTruth = String(row.compiled_truth ?? '');
        let timeline = String(row.timeline ?? '');

        if (quarantine?.isQuarantined?.(frontmatter) === true) {
          compiledTruth = '';
          timeline = '';
        } else if (row.body_storage === 'segmented' && typeof ingest?.materializeSegmentedBody === 'function') {
          const mat = await ingest.materializeSegmentedBody(opts.engine, Number(row.id), sourceId);
          compiledTruth = String(mat?.compiled_truth ?? '');
          timeline = String(mat?.timeline ?? '');
        }

        if (typeof remoteBody?.sanitizeRemoteBody === 'function') {
          let omitRows: ReadonlySet<number> | undefined;
          if (typeof opts.engine?.readFenceOverlayRows === 'function') {
            if (typeof fenceOverlay?.loadFenceChunkOverlay === 'function') {
              const overlay = await runUnbound(() =>
                fenceOverlay.loadFenceChunkOverlay(
                  opts.engine,
                  { sourceId: row.source_id, slug: lastSlug, compiled_truth: compiledTruth, timeline },
                  { hideHeld: true },
                ),
              );
              omitRows = overlay?.omit;
            } else if (typeof fenceOverlay?.heldRowsForCaller === 'function') {
              omitRows = await runUnbound(() =>
                fenceOverlay.heldRowsForCaller(
                  opts.engine,
                  true,
                  { sourceId: row.source_id, slug: lastSlug, compiled_truth: compiledTruth, timeline },
                ),
              );
            }
          }
          const sanitizeOpts = { includeWithdrawn: true, keepMaterializedMarkers: false, ...(omitRows ? { omitRows } : {}) };
          compiledTruth = remoteBody.sanitizeRemoteBody(compiledTruth, sanitizeOpts);
          timeline = remoteBody.sanitizeRemoteBody(timeline, sanitizeOpts);
        }

        const tags = tagsById.get(Number(row.id)) ?? [];
        const rawMarkdown = typeof markdownMod?.serializeMarkdown === 'function'
          ? markdownMod.serializeMarkdown({ ...frontmatter, slug: lastSlug }, compiledTruth, timeline, { type: row.type || 'note', title: row.title || lastSlug, tags })
          : renderFallbackMarkdown(frontmatter, compiledTruth, timeline, { slug: lastSlug, type: row.type || 'note', title: row.title || lastSlug, tags });

        // R60: strip signed storage / presigned URLs before hashing or writing to disk.
        const stripped = stripSignedUrls(rawMarkdown);
        redactedUrlCount += stripped.redactedCount;
        const buf = Buffer.from(stripped.text, 'utf8');

        if (!dryRun && totalBytes + buf.length > maxExportBytes) {
          throw new LiveRecallAbort(
            'LR_EXPORT_CAP',
            'export reached ' + (totalBytes + buf.length) + ' bytes after ' + fileCount + ' files, exceeding --max-export-bytes ' + maxExportBytes,
          );
        }

        if (!dryRun) {
          if (filesSinceDiskCheck >= DISK_CHECK_INTERVAL_FILES || bytesSinceDiskCheck >= DISK_CHECK_INTERVAL_BYTES) {
            diskPct = assertDiskUsageWithinCap(diskTarget, maxDiskUsagePct, measureDisk);
            filesSinceDiskCheck = 0;
            bytesSinceDiskCheck = 0;
          }
          const absFile = ensureConfinedParentDir(rootReal, relPath);
          writeFileSync(absFile, buf, { mode: 0o600 });
          chmodSync(absFile, 0o600);
          filesSinceDiskCheck++;
          bytesSinceDiskCheck += buf.length;
        }

        hash.update(relPath + '\0' + buf.length + '\0').update(buf).update('\0');
        fileCount++;
        totalBytes += buf.length;
        opts.onAfterFile?.(fileCount, totalBytes);
      }

      if (rows.length < batchSize) break;
    }
  } finally {
    if (prevUmask !== null) process.umask(prevUmask);
  }

  return {
    export_sha256: hash.digest('hex'),
    export_file_count: fileCount,
    export_bytes: totalBytes,
    redacted_url_count: redactedUrlCount,
    skipped_private_or_unsafe: skippedPrivateOrUnsafe,
    disk_usage_pct: Math.round(diskPct * 100) / 100,
    within_export_cap: totalBytes <= maxExportBytes,
    within_disk_cap: Number.isFinite(diskPct) && diskPct <= maxDiskUsagePct,
    max_export_bytes: maxExportBytes,
    max_disk_usage_pct: maxDiskUsagePct,
    dry_run: dryRun,
  };
}

export interface ExportHandle {
  readonly dir: string;
  readonly rootReal: string;
  readonly stats: ExportStats;
  cleanup(): boolean;
  isDeleted(): boolean;
}

/**
 * Create a confined 0700 temp directory and populate it strictly via read-only SQL.
 * If export fails (cap exceeded, disk full, privacy error), the directory is
 * deleted and verified gone before rethrowing.
 */
export async function openExportedBrain(opts: Omit<ExportPagesOptions, 'dryRun' | 'exportDir'>): Promise<ExportHandle> {
  const exportRoot = opts.exportRoot ?? defaultExportRoot();
  const measureDisk = opts.diskUsagePct ?? filesystemUsagePct;
  const maxDiskUsagePct = opts.maxDiskUsagePct ?? DEFAULT_MAX_DISK_USAGE_PCT;
  assertDiskUsageWithinCap(exportRoot, maxDiskUsagePct, measureDisk);
  const handle = createConfinedExportDir(exportRoot);
  try {
    const stats = await exportRemoteAccessiblePages({ ...opts, dryRun: false, exportRoot, exportDir: handle.dir });
    return {
      dir: handle.dir,
      rootReal: handle.rootReal,
      stats,
      cleanup: () => handle.cleanup(),
      isDeleted: () => handle.isDeleted(),
    };
  } catch (err) {
    try {
      handle.cleanup();
    } catch {
      // Preserve the original export failure while guaranteeing best-effort removal.
    }
    throw err;
  }
}

// ─── Standalone CLI (--dry-run-export) ────────────────────────────────────────────────────────────────────────────

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export async function main(argv: string[]): Promise<number> {
  const dryRun = argv.includes('--dry-run-export');
  if (!dryRun) {
    console.error('usage: grep-export.ts --dry-run-export (--fixture | --gbrain <checkout>@<commit> [--database-url-env LIVE_RECALL_DATABASE_URL]) [--export-root <dir>] [--max-export-bytes <bytes>] [--max-disk-usage-pct <pct>] [--out <json>]');
    return 2;
  }
  const fixture = argv.includes('--fixture');
  const databaseUrlEnv = flag(argv, '--database-url-env') ?? 'LIVE_RECALL_DATABASE_URL';
  const exportRoot = flag(argv, '--export-root') ?? defaultExportRoot();
  const maxExportBytes = flag(argv, '--max-export-bytes') ? parseByteLimit(flag(argv, '--max-export-bytes')!) : DEFAULT_MAX_EXPORT_BYTES;
  const maxDiskUsagePct = flag(argv, '--max-disk-usage-pct') ? Number(flag(argv, '--max-disk-usage-pct')) : DEFAULT_MAX_DISK_USAGE_PCT;
  const outPath = flag(argv, '--out');
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));

  delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
  const counters: GuardCounters = { refusals: {} };
  let engine: any;
  let close: () => Promise<void>;
  try {
    if (fixture) {
      const b = await buildFixtureBrain(gut, join(resolve(import.meta.dir, '../../..'), 'eval/data/live-recall-v1/phase2-pages'));
      engine = b.engine;
      close = b.close;
      installGuards(engine, counters);
      await verifyReadOnly(engine);
      await checkSchema(engine, gut);
    } else {
      const b = await openPostgresBrain(gut, databaseUrlEnv, counters);
      engine = b.engine;
      close = b.close;
    }
    try {
      const visibility = await importGbrain<any>(gut, 'src/core/search/private-visibility.ts');
      const relaxed = typeof visibility.readRemotePolicyNow === 'function' ? (await visibility.readRemotePolicyNow(engine)).privacyRelaxed : await visibility.remotePrivacyRelaxed(engine);
      if (relaxed !== false) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'search.remote_private_pages relaxes remote private-page visibility');
      const aliases = await engine.getConfig(visibility.HONOR_ALIASES_KEY ?? 'visibility.honor_aliases').then((v: unknown) => String(v ?? '').trim().toLowerCase(), () => 'unreadable');
      if (['false', '0', 'off', 'no', 'unreadable'].includes(aliases)) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'visibility.honor_aliases is off or unreadable');
      const caller = await importGbrain<any>(gut, 'src/core/access/caller.ts').catch(() => null);
      const bound = String((await engine.getConfig(caller?.STDIO_MEMBER_KEY ?? 'mcp.stdio_member').catch(() => 'unreadable')) ?? '').trim();
      const access = typeof caller?.remoteCallerAccess === 'function' ? await caller.remoteCallerAccess(engine, undefined, undefined, 'stdio') : null;
      const wider = access && (('owner' in access && access.owner !== false) || access.hidePrivate !== true || [access.identity, access.audienceIdentities, access.privateReadableSources].some(l => !Array.isArray(l) || l.length > 0));
      if (bound || wider) throw new LiveRecallAbort('LR_PRIVACY_RELAXED', 'stdio session is bound to a member or reads as the brain owner');
      const server = await importGbrain<any>(gut, 'src/mcp/server.ts');
      const scope = await server.resolveMcpStdioSourceScope(engine);
      const sourceId = String(scope?.sourceId ?? 'default');
      const stats = await exportRemoteAccessiblePages({ gut, engine, sourceId, exportRoot, dryRun: true, maxExportBytes, maxDiskUsagePct });
      const summary = {
        ...stats,
        source_scope_default: sourceId === 'default',
        guard_refusals: counters.refusals,
      };
      if (outPath) writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
      console.log(JSON.stringify(summary, null, 2));
      return stats.within_export_cap && stats.within_disk_cap ? 0 : 3;
    } finally {
      await close();
    }
  } catch (e) {
    if (e instanceof LiveRecallAbort) {
      console.error('ABORT ' + e.code + ': ' + e.detail);
      console.error('fix: ' + ABORT_CODES[e.code]);
      return 3;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

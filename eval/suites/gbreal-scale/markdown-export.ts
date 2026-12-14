/**
 * Deterministic converter from locked #833 HistoryEntry records into GBrain Markdown pages.
 *
 * Uses strictly GBrain's documented Markdown format:
 *   - YAML frontmatter (slug, type, title, created_at)
 *   - Plain body containing the exact visible summary, args, and result fields from #833
 *   - Optional native GBrain `## Links` fence (`<!--- gbrain:links:begin -->` ... `end`)
 *     representing explicit `supersedes` edges when `includeSupersedesLinks` is enabled
 *     (exact same Markdown representation written by `add_link` on managed brains since v0.60.441.0).
 *
 * Zero harness-side hints, zero answer tokens beyond the raw entry record, zero synthetic scoring tags.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GeneratedScaleFixture, HistoryEntry } from '../learn-scale/types.ts';

export interface ExportedCorpusBundle {
  rootDir: string;
  alphaDir: string;
  betaDir: string;
  alphaSlugs: string[];
  betaSlugs: string[];
  deletedSlugs: string[];
  revokedSlugs: string[];
  supersedesEdges: Array<{ fromSlug: string; toSlug: string }>;
  cutoffSeq: number;
  cutoffIso: string;
  postCutoffEntriesCount: number;
  postCutoffSupersedesCount: number;
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatKeyValueRecord(rec: Record<string, string | number>): string {
  const entries = Object.entries(rec);
  if (entries.length === 0) return '';
  return entries.map(([k, v]) => `${k}=${String(v)}`).join(' ');
}

/**
 * Serialize one HistoryEntry into a clean GBrain Markdown document.
 * `supersedesTarget` is emitted ONLY as a native GBrain `## Links` fence row
 * (link_type = `supersedes`) when present and permitted in the corpus.
 */
export function renderEntryMarkdown(
  entry: HistoryEntry,
  opts: { includeSupersedesFence: boolean; permittedTargetSlugs?: ReadonlySet<string> },
): string {
  const argsLine = formatKeyValueRecord(entry.args);
  const resultLine = formatKeyValueRecord(entry.result);
  const parts: string[] = [
    '---',
    `slug: ${entry.eventId}`,
    'type: note',
    `title: "${entry.eventId} ${entry.service}"`,
    `date: "${entry.timestampIso}"`,
    `created_at: "${entry.timestampIso}"`,
    '---',
    '',
    `# ${entry.eventId}`,
    '',
    entry.summary,
  ];
  if (argsLine) parts.push(`args: ${argsLine}`);
  if (resultLine) parts.push(`result: ${resultLine}`);
  parts.push(`recorded_at: ${entry.timestampIso} seq=${entry.seq} kind=${entry.kind}`);

  if (
    opts.includeSupersedesFence &&
    entry.supersedesEventId &&
    (!opts.permittedTargetSlugs || opts.permittedTargetSlugs.has(entry.supersedesEventId))
  ) {
    parts.push(
      '',
      '## Links',
      '<!--- gbrain:links:begin -->',
      '| target | type | source | context |',
      '| --- | --- | --- | --- |',
      `| ${escapeCell(entry.supersedesEventId)} | supersedes | manual | supersedes prior operational record |`,
      '<!--- gbrain:links:end -->',
    );
  }
  return parts.join('\n') + '\n';
}

/**
 * Resolve the exact ISO timestamp of the fixture's cutoff sequence (the maximum timestampIso
 * among all entries with seq <= cutoffSeq).
 */
export function resolveFixtureCutoffIso(fixture: GeneratedScaleFixture): string {
  let maxIso = '1970-01-01T00:00:00.000Z';
  for (const e of fixture.entries) {
    if (e.seq <= fixture.cutoffSeq && e.timestampIso > maxIso) {
      maxIso = e.timestampIso;
    }
  }
  return maxIso;
}

/**
 * Materialize a clean directory layout for `gbrain import` from a locked #833 fixture.
 *
 * When `includePostCutoff` is false (mandatory for Q1 physically frozen pre-cutoff DBs),
 * ONLY entries with `seq <= fixture.cutoffSeq` are exported; zero post-cutoff entries exist
 * on disk or in the database.
 *
 * When `includePostCutoff` is true (used strictly by the separate $0 Q2 temporal-integrity
 * regression), post-cutoff entries and their `supersedes` links are included so Q2 can test
 * unmodified `v0.60.844.0`'s `--until` / `search` isolation directly.
 */
export function exportFixtureToMarkdown(
  fixture: GeneratedScaleFixture,
  rootDir: string,
  opts: { includePostCutoff?: boolean; includeSupersedesFence?: boolean } = {},
): ExportedCorpusBundle {
  const includePostCutoff = opts.includePostCutoff === true;
  const includeSupersedesFence = opts.includeSupersedesFence !== false;

  rmSync(rootDir, { recursive: true, force: true });
  const alphaDir = join(rootDir, 'alpha');
  const betaDir = join(rootDir, 'beta');
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });

  const cutoffIso = resolveFixtureCutoffIso(fixture);

  const selectedEntries = fixture.entries.filter(e => (includePostCutoff ? true : e.seq <= fixture.cutoffSeq));
  const deletedSlugs: string[] = [];
  const revokedSlugs: string[] = [];
  const pageEntries: HistoryEntry[] = [];

  for (const e of selectedEntries) {
    if (e.kind === 'deletion_tombstone') {
      if (e.targetEventId) deletedSlugs.push(e.targetEventId);
      continue;
    }
    if (e.kind === 'revocation_event') {
      if (e.targetEventId && e.revokedPrincipal === 'eng-operator-1') {
        revokedSlugs.push(e.targetEventId);
      }
      continue;
    }
    pageEntries.push(e);
  }

  // Sort by seq ascending so predecessors precede successors in directory order.
  pageEntries.sort((a, b) => a.seq - b.seq);

  const deletedSet = new Set(deletedSlugs);
  const alphaSlugs: string[] = [];
  const betaSlugs: string[] = [];
  const alphaPermittedIds = new Set<string>();
  for (const e of pageEntries) {
    if (e.scope.tenantId === 'tenant-alpha') {
      alphaPermittedIds.add(e.eventId);
    }
  }

  const supersedesEdges: Array<{ fromSlug: string; toSlug: string }> = [];
  let postCutoffEntriesCount = 0;
  let postCutoffSupersedesCount = 0;

  for (let i = 0; i < pageEntries.length; i++) {
    const e = pageEntries[i]!;
    if (e.seq > fixture.cutoffSeq) postCutoffEntriesCount += 1;
    const seqPrefix = String(e.seq).padStart(7, '0');
    const fileName = `${seqPrefix}-${e.eventId}.md`;

    if (e.scope.tenantId === 'tenant-alpha') {
      const targetOk =
        includeSupersedesFence &&
        e.supersedesEventId !== null &&
        alphaPermittedIds.has(e.supersedesEventId) &&
        !deletedSet.has(e.eventId) &&
        !deletedSet.has(e.supersedesEventId);
      if (targetOk && e.supersedesEventId) {
        supersedesEdges.push({ fromSlug: e.eventId, toSlug: e.supersedesEventId });
        if (e.seq > fixture.cutoffSeq) postCutoffSupersedesCount += 1;
      }
      const md = renderEntryMarkdown(e, {
        includeSupersedesFence: targetOk,
        permittedTargetSlugs: alphaPermittedIds,
      });
      writeFileSync(join(alphaDir, fileName), md, 'utf8');
      alphaSlugs.push(e.eventId);
    } else {
      const md = renderEntryMarkdown(e, { includeSupersedesFence: false });
      writeFileSync(join(betaDir, fileName), md, 'utf8');
      betaSlugs.push(e.eventId);
    }
  }

  return {
    rootDir,
    alphaDir,
    betaDir,
    alphaSlugs,
    betaSlugs,
    deletedSlugs: [...new Set(deletedSlugs)],
    revokedSlugs: [...new Set(revokedSlugs)],
    supersedesEdges,
    cutoffSeq: fixture.cutoffSeq,
    cutoffIso,
    postCutoffEntriesCount,
    postCutoffSupersedesCount,
  };
}

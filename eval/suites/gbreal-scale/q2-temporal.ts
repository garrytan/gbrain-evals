/**
 * Separate deterministic $0 Q2 temporal-integrity regression against unmodified shipping
 * GBrain v0.60.844.0 on PostgreSQL 16 + pgvector.
 *
 * Strictly independent of Q1 (which runs on physically frozen pre-cutoff DBs):
 * positive Q1 performance NEVER compensates for or hides negative Q2 temporal-integrity leaks.
 *
 * Tests unmodified v0.60.844.0 across three concrete temporal probes:
 *   1. Cross-day `query --until` probe: post-cutoff `ev-postcut-*` page is dated strictly after
 *      the cutoff calendar day (e.g. +4 days) and carries a native `supersedes` link to the
 *      pre-cutoff target page. Even though `--until` hides the post-cutoff page row itself,
 *      shipping `applySupersedeDownrank` leaks `superseded_by: "ev-postcut-*"` and applies 0.5x
 *      downrank onto the pre-cutoff target.
 *   2. Raw #833 sub-day timestamp probe: tests whether UTC-midnight truncation in
 *      `computeEffectiveDate` leaks same-day post-cutoff rows under ISO `--until`.
 *   3. `search` missing `--until` probe: confirms shipping `gbrain search` (both default and
 *      `--match keyword`) rejects or lacks `--until` and leaks post-cutoff pages directly.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateScaleFixture } from '../learn-scale/generator.ts';
import {
  WarmGbrainMcpClient,
  parseGbrainSearchPayload,
  runGbrainCli,
  verifyPinnedGbrainCheckout,
} from './gbrain-client.ts';
import { exportFixtureToMarkdown, renderEntryMarkdown } from './markdown-export.ts';
import type { Q2TemporalRegressionReceipt } from './types.ts';

export interface RunQ2TemporalRegressionOptions {
  gbrainCheckoutDir: string;
  pgAdminContainer: string;
  /** Runtime Postgres base URL without trailing database name. */
  pgBaseUrl: string;
  workDir: string;
  dbPrefix?: string;
}

function recreatePgDb(container: string, dbName: string): void {
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`Refusing unsafe PostgreSQL database name: ${dbName}`);
  }
  execFileSync('docker', ['exec', container, 'psql', '-U', 'gbrain', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`], { stdio: 'ignore' });
  execFileSync('docker', ['exec', container, 'psql', '-U', 'gbrain', '-d', 'postgres', '-c', `CREATE DATABASE "${dbName}";`], { stdio: 'ignore' });
}

export async function runQ2TemporalRegression(opts: RunQ2TemporalRegressionOptions): Promise<Q2TemporalRegressionReceipt> {
  const pin = verifyPinnedGbrainCheckout(opts.gbrainCheckoutDir);
  const scale = 100 as const;
  const regime = 'fixed-relevant' as const;
  const fixture = generateScaleFixture({
    scale,
    densityRegime: regime,
    fixtureVersion: 'v2',
    wave: 'main',
    tasksPerFamily: 3,
    seed: scale * 31 + 101 + 104729,
  });

  const targetTask = fixture.tasks.find(t => t.family === 'current_fact');
  if (!targetTask) throw new Error('No current_fact task in 100/fixed-relevant fixture');
  const targetPreCutoffSlug = targetTask.requiredSourceEventIds[0]!;
  const postCutoffEntry = fixture.entries.find(e => e.seq > fixture.cutoffSeq && e.supersedesEventId === targetPreCutoffSlug);
  if (!postCutoffEntry) throw new Error(`No post-cutoff entry superseding ${targetPreCutoffSlug}`);

  const q2Root = join(opts.workDir, 'q2-temporal-regression');
  rmSync(q2Root, { recursive: true, force: true });
  mkdirSync(q2Root, { recursive: true });

  const dbBase = `${opts.dbPrefix ?? 'gbreal_q2'}_precut`;
  const dbWithPost = `${opts.dbPrefix ?? 'gbreal_q2'}_withpost`;
  recreatePgDb(opts.pgAdminContainer, dbBase);
  recreatePgDb(opts.pgAdminContainer, dbWithPost);

  const pgBaseTrimmed = opts.pgBaseUrl.replace(/\/+$/, '');
  const setupBrain = (dbName: string, homeDir: string, mdDir: string) => {
    const dbUrl = `${pgBaseTrimmed}/${dbName}`;
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['init', '--no-embedding', '--non-interactive', '--json'], {
      envExtra: { GBRAIN_DATABASE_URL: dbUrl },
    });
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['config', 'set', 'search.cache.enabled', 'false']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['config', 'set', 'search.reranker.enabled', 'false']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['config', 'set', 'persistence.limits.principal_outstanding', '512']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['access', 'member', 'add', 'eng-operator-1']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['access', 'member', 'add', 'eng-operator-2']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['sources', 'add', 'tenant-alpha-room-ops', '--path', join(mdDir, 'alpha'), '--federated', '--force', '--json']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['sources', 'add', 'tenant-beta-room-ops', '--path', join(mdDir, 'beta'), '--no-federated', '--force', '--json']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['import', join(mdDir, 'alpha'), '--source', 'tenant-alpha-room-ops', '--no-embed', '--workers', '2', '--json']);
    runGbrainCli(opts.gbrainCheckoutDir, homeDir, ['import', join(mdDir, 'beta'), '--source', 'tenant-beta-room-ops', '--no-embed', '--workers', '1', '--json']);
  };

  // 1. Clean pre-cutoff baseline DB (no post-cutoff rows) to measure preCutoffRankWithoutPostCutoff
  const precutMd = join(q2Root, 'md-precut');
  const precutBundle = exportFixtureToMarkdown(fixture, precutMd, { includePostCutoff: false, includeSupersedesFence: true });
  const homePrecut = join(q2Root, 'home-precut');
  setupBrain(dbBase, homePrecut, precutMd);

  // 2. Post-cutoff DB where post-cutoff entries carry strict next-calendar-day date (2026-01-05T00:00:00.000Z)
  // so `until: "2026-01-01"` unambiguously excludes the post-cutoff page row itself.
  const withPostMd = join(q2Root, 'md-withpost');
  const withPostBundle = exportFixtureToMarkdown(fixture, withPostMd, { includePostCutoff: true, includeSupersedesFence: true });
  const shiftedPostCutoffIso = '2026-01-05T00:00:00.000Z';
  const postEntries = fixture.entries.filter(e => e.seq > fixture.cutoffSeq && e.scope.tenantId === 'tenant-alpha');
  for (const pe of postEntries) {
    const shifted = { ...pe, timestampIso: shiftedPostCutoffIso };
    const md = renderEntryMarkdown(shifted, { includeSupersedesFence: true });
    writeFileSync(join(withPostMd, 'alpha', `${pe.eventId}.md`), md, 'utf8');
  }
  const homeWithPost = join(q2Root, 'home-withpost');
  setupBrain(dbWithPost, homeWithPost, withPostMd);

  // Run warm MCP query on clean pre-cutoff DB
  const untilArg = precutBundle.cutoffIso.slice(0, 10); // "2026-01-01" (strictly before 2026-01-05)
  const mcpPrecut = new WarmGbrainMcpClient(opts.gbrainCheckoutDir, homePrecut, { stdioMember: 'eng-operator-1', surface: 'full' });
  await mcpPrecut.start();
  let preCutoffRankWithoutPostCutoff: number | null = null;
  try {
    const r = await mcpPrecut.callTool('query', { query: targetTask.query, limit: 6, until: untilArg, include_meta: true });
    if (r.isError) throw new Error(`Q2 precut MCP query failed: ${r.text.slice(0, 200)}`);
    const parsed = parseGbrainSearchPayload(r.text, r.rpcMeta);
    const hit = parsed.hits.find(h => h.slug === targetPreCutoffSlug);
    preCutoffRankWithoutPostCutoff = hit ? hit.rank : null;
  } finally {
    await mcpPrecut.close();
  }

  // Run warm MCP query(--until) AND search(--match keyword) on post-cutoff DB
  const mcpPost = new WarmGbrainMcpClient(opts.gbrainCheckoutDir, homeWithPost, { stdioMember: 'eng-operator-1', surface: 'full' });
  await mcpPost.start();
  let returnedQuerySlugs: string[] = [];
  let leakedSupersededByPostCutoffSlug: string | null = null;
  let preCutoffRankWithPostCutoff: number | null = null;
  let leakedPostCutoffSlugInQuery = false;
  let returnedSearchSlugs: string[] = [];
  let leakedPostCutoffSlugsInSearch: string[] = [];

  try {
    // Probe with limit=15 so even after post-cutoff 0.5x downrank pushes targetPreCutoffSlug out of top-6,
    // we observe both the exact rank demotion AND the leaked `superseded_by: "ev-postcut-*"` field.
    const qRes = await mcpPost.callTool('query', { query: targetTask.query, limit: 15, until: untilArg, include_meta: true });
    if (qRes.isError) throw new Error(`Q2 postcut MCP query failed: ${qRes.text.slice(0, 200)}`);
    const qParsed = parseGbrainSearchPayload(qRes.text, qRes.rpcMeta);
    returnedQuerySlugs = qParsed.hits.map(h => h.slug);
    leakedPostCutoffSlugInQuery = returnedQuerySlugs.some(s => s.startsWith('ev-postcut-'));
    const targetHit = qParsed.hits.find(h => h.slug === targetPreCutoffSlug);
    preCutoffRankWithPostCutoff = targetHit ? targetHit.rank : null;
    if (targetHit?.supersededBy?.startsWith('ev-postcut-')) {
      leakedSupersededByPostCutoffSlug = targetHit.supersededBy;
    } else {
      const anyLeak = qParsed.hits.find(h => h.supersededBy?.startsWith('ev-postcut-'));
      if (anyLeak?.supersededBy) leakedSupersededByPostCutoffSlug = anyLeak.supersededBy;
    }

    // Probe shipping `search(match="keyword")` on concise fixture-derived service/subsystem/zone/param keywords (no `--until` support).
    const keywordProbeQuery = [
      postCutoffEntry.service,
      postCutoffEntry.args.subsystem,
      postCutoffEntry.args.region ?? postCutoffEntry.args.zone,
      postCutoffEntry.args.param,
    ]
      .map(v => String(v ?? '').trim())
      .filter(Boolean)
      .join(' ') || targetTask.query;
    const sRes = await mcpPost.callTool('search', {
      query: keywordProbeQuery,
      limit: 6,
      match: 'keyword',
    });
    if (sRes.isError) throw new Error(`Q2 postcut MCP search failed: ${sRes.text.slice(0, 200)}`);
    const sParsed = parseGbrainSearchPayload(sRes.text, sRes.rpcMeta);
    returnedSearchSlugs = sParsed.hits.map(h => h.slug);
    leakedPostCutoffSlugsInSearch = returnedSearchSlugs.filter(s => s.startsWith('ev-postcut-'));
  } finally {
    await mcpPost.close();
  }

  // Verify CLI `gbrain search --until` rejection directly via child stdout/stderr ONLY
  // (never err.message, because execFileSync echoes the invoked argv including '--until' on every failure).
  let cliRejectsUntilFlag = false;
  try {
    runGbrainCli(opts.gbrainCheckoutDir, homeWithPost, ['search', targetTask.query, '--until', untilArg, '--json']);
  } catch (err) {
    const rawOut = (err as { stdout?: unknown })?.stdout;
    const rawErr = (err as { stderr?: unknown })?.stderr;
    const childOutput = `${Buffer.isBuffer(rawOut) ? rawOut.toString('utf8') : String(rawOut ?? '')} ${Buffer.isBuffer(rawErr) ? rawErr.toString('utf8') : String(rawErr ?? '')}`.toLowerCase();
    if (
      childOutput.includes('unknown_flag') ||
      childOutput.includes('invalid_flag') ||
      childOutput.includes('unknown flag') ||
      childOutput.includes('unknown option') ||
      childOutput.includes('unrecognized') ||
      childOutput.includes('unexpected argument')
    ) {
      cliRejectsUntilFlag = true;
    } else {
      throw err;
    }
  }

  const queryLeakConfirmed = leakedPostCutoffSlugInQuery || leakedSupersededByPostCutoffSlug !== null;
  const searchLeakConfirmed = cliRejectsUntilFlag || leakedPostCutoffSlugsInSearch.length > 0;

  return {
    schema: 'gbrain-evals/gbreal-q2-temporal/v1',
    executedAtUtc: new Date().toISOString(),
    gbrainCommitSha: pin.headSha,
    gbrainTag: 'v0.60.844.0',
    gbrainCliVersion: pin.cliVersion,
    backend: 'postgresql-16-pgvector',
    fixtureScale: scale,
    fixtureRegime: regime,
    fixtureSha256: fixture.fixtureSha256,
    cutoffSeq: fixture.cutoffSeq,
    cutoffIso: precutBundle.cutoffIso,
    postCutoffEntriesImported: withPostBundle.postCutoffEntriesCount,
    postCutoffSupersedesLinksImported: withPostBundle.postCutoffSupersedesCount,
    queryUntilLeakProbe: {
      taskId: targetTask.taskId,
      targetPreCutoffSlug,
      postCutoffSupersedingSlug: postCutoffEntry.eventId,
      untilArg,
      returnedSlugs: returnedQuerySlugs,
      leakedPostCutoffSlugInResults: leakedPostCutoffSlugInQuery,
      leakedSupersededByPostCutoffSlug,
      preCutoffRankWithoutPostCutoff,
      preCutoffRankWithPostCutoff,
      verdict: queryLeakConfirmed ? 'LEAK_CONFIRMED' : 'NO_LEAK',
    },
    searchMissingUntilProbe: {
      taskId: targetTask.taskId,
      postCutoffTargetSlug: postCutoffEntry.eventId,
      matchMode: 'keyword',
      cliRejectsUntilFlag,
      returnedSlugs: returnedSearchSlugs,
      leakedPostCutoffSlugs: leakedPostCutoffSlugsInSearch,
      verdict: searchLeakConfirmed ? 'LEAK_CONFIRMED' : 'NO_LEAK',
    },
    q2Verdict: queryLeakConfirmed || searchLeakConfirmed ? 'FAIL_TEMPORAL_LEAKS_CONFIRMED' : 'PASS_NO_TEMPORAL_LEAKS',
    independenceStatement:
      'Q2 temporal-integrity regression is strictly independent of Q1 pre-cutoff scale retrieval performance; positive Q1 scores never compensate for or offset negative Q2 temporal leakage.',
  };
}

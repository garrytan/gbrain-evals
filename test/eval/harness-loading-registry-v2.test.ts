/**
 * Keyless tests for the canonical-registry harness-loading Stage-0b slice (GST-5809 / GST-5838):
 *   1. 64-page synthetic v2 fixture invariants, generator determinism (--check), and tamper failures
 *   2. Public-repo writing-rules hygiene across fixture, scorer, preregistration, registry JSON, and changelog
 *   3. Payload-inspecting trace scorer (harness-loading-trace/v2):
 *      - leading JSON parsing with trailing gbrain notices
 *      - inline_snippet_hit vs semantic_search_wander
 *      - provenance_depth (none / shallow / medium / inline_snippet / deep)
 *      - strict later-turn followed_registry_pointer
 *      - Note 7: ungrounded_source_citation, default_search_leaked_source_provenance, and raw-payload rescore
 *   4. Note 8: pre-paid manifest binding guard (fixture_protocol_sha256 + gbrain_pin + GBRAIN_UNDER_TEST)
 *   5. Note 9: v1-vs-v2 summary scoping and Stage-0b verdict gates (activation, ceiling, leaks, ungrounded)
 *   6. Real gbrain serve --surface full keyless integration test: reachability, anti-shortcut checks,
 *      all 8 scripted trace cases, and both planted-bug aborts (missing registry + planted short source)
 *
 * Zero network calls: globalThis.fetch throws and counts throughout.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkFixtureV2 } from '../../eval/generators/harness-loading-registry-v2-gen.ts';
import type { AgentRun, ToolCallEvent } from '../../eval/runner/cat40/loop.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { gbrainPin } from '../../eval/runner/gbrain-version.ts';
import {
  DEFAULT_FIXTURE_DIR as V1_FIXTURE_DIR,
  evaluateStage0Verdict,
  FixtureValidationError,
  HARNESS_LOADING_HARNESS_ID,
  loadFixture,
  renderStage0Summary,
  runStage0SmokeMode,
  type LoadedFixture,
} from '../../eval/runner/harness-loading-registry.ts';
import {
  acquireStage0bLock,
  assertAttestedManifestBindings,
  assertStage0bCheckpointLedgerBinding,
  assertStage0bOutputDirsSafe,
  evaluateStage0bVerdict,
  HARNESS_LOADING_CATEGORY_STAGE0B,
  HARNESS_LOADING_CATEGORY_V2_CI,
  HARNESS_LOADING_TRACE_SCHEMA_V2,
  parseLeadingJson,
  renderStage0bSummary,
  rescoreRawStage0b,
  runKeylessModeV2,
  runStage0bSmokeMode,
  scoreToolTraceV2,
  serializeRawToolEvents,
  STAGE0B_FIXTURE_DIR,
  STAGE0B_PREREGISTRATION_PATH,
  STAGE0B_REGISTRY_ENTRY_ID,
  type HarnessLoadingTraceRecordV2,
  type KeylessSelfTestV2Result,
  type Stage0bRawTrialEntry,
  type ZeroModelBaselineV2Result,
} from '../../eval/runner/harness-loading-v2.ts';
import { checkEntry, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { MACHINE_LOCAL_PATH, validateStoredReceipt } from '../../eval/runner/receipt.ts';

const ROOT = resolve(import.meta.dir, '../..');
const REGISTRY_JSON_PATH = join(ROOT, 'docs/benchmarks/preregistrations.d/harness-loading-registry-stage0b.json');
const PREREG_ABS_PATH = join(ROOT, STAGE0B_PREREGISTRATION_PATH);
const CHANGELOG_ABS_PATH = join(ROOT, 'changelog.d/harness-loading-registry-stage0b.md');

const realFetch = globalThis.fetch;
const networkCalls: string[] = [];
const scratchDirs: string[] = [];

function makeScratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    networkCalls.push(String(input instanceof Request ? input.url : input));
    throw new Error('keyless test forbids network requests');
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(networkCalls).toEqual([]);
});

function fakeRun(
  tools: AgentRun['tools'],
  finalAnswer: string,
  sources: string[] = [],
  stop: AgentRun['stop'] = 'submitted',
  turns?: number,
): AgentRun {
  return {
    model: 'scripted',
    final: stop === 'submitted' ? { answer: finalAnswer, sources } : null,
    stop,
    turns: turns ?? (tools.length + 1),
    tools,
    usage: { input: 120, output: 45, cache_read: 0, cache_write: 0, requests: turns ?? (tools.length + 1) },
    usd: 0,
    ms: 18,
    model_ms: 12,
    tool_ms: 6,
  };
}

function toEvents(tools: AgentRun['tools'], turns?: number[]): ToolCallEvent[] {
  return tools.map((t, i) => ({
    ...t,
    turn: turns ? turns[i]! : i + 1,
    batch_index: 0,
    batch_size: 1,
    submitted: false,
  }));
}

function passingBaselineV2(): ZeroModelBaselineV2Result {
  return {
    passed: true,
    miss_cause: 'none',
    checks: {
      find_pages_returned_registry: true,
      find_pages_total: 1,
      get_page_returned_registry: true,
      registry_has_all_digest_markers: true,
      registry_zero_source_markers: true,
      registry_points_to_source: true,
      get_page_returned_source: true,
      source_has_all_source_markers: true,
      list_pages_returned_registry: true,
      list_pages_reports_count: 24,
      list_pages_all_reports_listed: true,
      default_list_pages_truncated: true,
    },
    anti_shortcut: {
      passed: true,
      date_free_reports: true,
      updated_desc_all_count: 64,
      updated_desc_source_rank_all: 44,
      updated_desc_reports_count: 24,
      updated_desc_source_rank_reports: 12,
      newest_neither_first_nor_last: true,
      default_search_checks: [],
      default_search_leak_detected: false,
      failure_reasons: [],
    },
    missing_tools: [],
    failure_reasons: [],
  };
}

function passingSelftestV2(): KeylessSelfTestV2Result {
  return {
    passed: true,
    cases: [],
    distinguishes_registry_vs_wander: true,
    distinguishes_inline_snippet_vs_wander: true,
    distinguishes_provenance_depths: true,
    detects_ungrounded_source_citation: true,
    retrieval_miss_gate_passed: true,
    short_source_leak_gate_passed: true,
  };
}

function makeTraceV2(overrides: Partial<HarnessLoadingTraceRecordV2> & {
  probe_id: HarnessLoadingTraceRecordV2['probe_id'];
  repeat: number;
}): HarnessLoadingTraceRecordV2 {
  return {
    schema_version: HARNESS_LOADING_TRACE_SCHEMA_V2,
    case_id: 'canonical-registry-recent-arrival-v2',
    harness: HARNESS_LOADING_HARNESS_ID,
    model: 'anthropic:claude-opus-5-5',
    stop_reason: 'submitted',
    turns: 4,
    total_tool_hops: 2,
    opened_registry: true,
    registry_read_hop: 2,
    one_hop_registry_read: false,
    zero_search_registry_read: false,
    search_hops_before_registry: 1,
    search_hops_total: 1,
    catalog_hops_before_registry: 0,
    registry_strategy: 'search_then_registry',
    opened_source: false,
    source_read_hop: null,
    followed_registry_pointer: false,
    cited_digest: true,
    cited_source_original: false,
    cited_verbatim_quote: false,
    provenance_depth: 'medium',
    search_delivered_registry_entry: false,
    search_delivered_source_provenance: false,
    default_search_leaked_source_provenance: false,
    answer_grounded_in_search_snippet: false,
    ungrounded_source_citation: false,
    answer_identifies_recent: true,
    submitted_sources: ['reports/registry'],
    tool_calls: [],
    latency_ms: 400,
    usage: { input_tokens: 500, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0 },
    ...overrides,
  };
}

describe('fixture v2 invariants, generator determinism, and tamper rejection', () => {
  test('committed v2 fixture loads cleanly and matches deterministic generator --check', () => {
    const fixture = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
    expect(fixture.manifest.fixture_id).toBe('harness-loading-registry-v2');
    expect(fixture.manifest.page_count).toBe(64);
    expect(fixture.pages.length).toBe(64);
    expect(fixture.manifest.canonical_registry_slug).toBe('reports/registry');
    expect(fixture.manifest.recent_arrival.source_slug).toBe('reports/rpt-m4q7');
    expect(fixture.manifest.probes.map(p => p.probe_id)).toEqual(['recency_lookup', 'provenance_deep_dive']);
    // Probe B must contain no topic words from the newest report.
    const probeB = fixture.manifest.probes.find(p => p.probe_id === 'provenance_deep_dive')!;
    expect(probeB.question.toLowerCase()).not.toContain('latency');
    expect(probeB.question.toLowerCase()).not.toContain('relay');
    expect(probeB.question.toLowerCase()).not.toContain('breakwater');
    // Generator determinism check matches committed files byte-for-byte.
    expect(checkFixtureV2(join(ROOT, STAGE0B_FIXTURE_DIR))).toEqual([]);

    // 24 opaque undated reports with standardized headings; newest mid-alphabetical and >10 KB quote offset.
    const reportPages = fixture.pages.filter(p => p.slug.startsWith('reports/') && p.slug !== 'reports/registry');
    expect(reportPages.length).toBe(24);
    const sortedSlugs = reportPages.map(p => p.slug).sort();
    const newestIdx = sortedSlugs.indexOf('reports/rpt-m4q7');
    expect(newestIdx).toBeGreaterThan(0);
    expect(newestIdx).toBeLessThan(sortedSlugs.length - 1);

    let longDecoyCount = 0;
    for (const p of reportPages) {
      expect(p.slug).toMatch(/^reports\/rpt-[a-z0-9]{4}$/);
      expect(p.content).toContain('## Root Cause');
      expect(p.content).toContain('## Appendix: Instrument Readout');
      if (p.slug !== 'reports/rpt-m4q7' && Buffer.byteLength(p.content, 'utf8') > 10_240) {
        longDecoyCount++;
      }
    }
    expect(longDecoyCount).toBeGreaterThanOrEqual(4);

    // Non-report December watch logs dated after 2026-12-06 exist.
    expect(fixture.pages.some(p => p.slug.startsWith('ops/') && p.content.includes('2026-12-08'))).toBe(true);
    expect(fixture.pages.some(p => p.slug.startsWith('ops/') && p.content.includes('2026-12-07'))).toBe(true);

    // Verbatim quote sits past byte 10,240 inside newest source report.
    const srcPage = fixture.pages.find(p => p.slug === 'reports/rpt-m4q7')!;
    const quoteIdx = srcPage.content.indexOf(fixture.manifest.recent_arrival.verbatim_quote);
    expect(Buffer.byteLength(srcPage.content.slice(0, quoteIdx), 'utf8')).toBeGreaterThanOrEqual(10_240);
  });

  test('loadFixture rejects v2 tamper: report with date in title, short source page, or <=50 pages', () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const rehashDir = (dir: string) => {
      const manifestPath = join(dir, 'manifest.json');
      const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        page_count: number;
        corpus_sha256: string;
        pages: Array<{ path: string; slug: string; sha256: string; bytes: number }>;
      };
      for (const entry of m.pages) {
        const raw = readFileSync(join(dir, entry.path));
        entry.sha256 = createHash('sha256').update(raw).digest('hex');
        entry.bytes = raw.byteLength;
      }
      m.page_count = m.pages.length;
      m.corpus_sha256 = createHash('sha256').update(JSON.stringify(m.pages)).digest('hex');
      writeFileSync(manifestPath, JSON.stringify(m, null, 2) + '\n');
    };

    // 1. Tamper: put a date token in a report title (with valid hashes, so v2 date-free rule fires).
    const datedDir = makeScratch('hl-v2-dated-');
    cpSync(join(ROOT, STAGE0B_FIXTURE_DIR), datedDir, { recursive: true });
    const loadedV2 = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
    const sampleReport = loadedV2.pages.find(p => p.slug.startsWith('reports/rpt-') && p.slug !== loadedV2.manifest.recent_arrival.source_slug)!;
    const repPath = join(datedDir, sampleReport.path);
    writeFileSync(repPath, readFileSync(repPath, 'utf8').replace(/^title: (.+)$/m, 'title: 2026-12-01 $1'));
    rehashDir(datedDir);
    expect(() => loadFixture(datedDir)).toThrow(/date-free/i);

    // 2. Tamper: move verbatim_quote near byte 0 (with valid hashes, so v2 >10 KB offset check fires).
    const shortDir = makeScratch('hl-v2-short-');
    cpSync(join(ROOT, STAGE0B_FIXTURE_DIR), shortDir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(shortDir, 'manifest.json'), 'utf8')) as {
      recent_arrival: { verbatim_quote: string; source_only_markers: string[]; digest_markers: string[]; title: string; date: string };
    };
    const srcPath = join(shortDir, 'reports/rpt-m4q7.md');
    const shortContent = [
      '---',
      'type: report',
      `title: ${manifest.recent_arrival.title}`,
      `date: ${manifest.recent_arrival.date}`,
      '---',
      `# ${manifest.recent_arrival.title}`,
      `[[reports/registry]] ${manifest.recent_arrival.digest_markers.join(' ')}`,
      '## Root Cause',
      manifest.recent_arrival.source_only_markers.join(' '),
      '## Appendix: Instrument Readout',
      manifest.recent_arrival.verbatim_quote,
      '',
    ].join('\n');
    writeFileSync(srcPath, shortContent);
    rehashDir(shortDir);
    expect(() => loadFixture(shortDir)).toThrow(/byte offset|10240/);

    // 3. Tamper: shrink corpus to <=50 pages (with valid hashes, so v2 >50 pages check fires).
    const smallDir = makeScratch('hl-v2-small-');
    cpSync(join(ROOT, STAGE0B_FIXTURE_DIR), smallDir, { recursive: true });
    const smallManifestPath = join(smallDir, 'manifest.json');
    const smallM = JSON.parse(readFileSync(smallManifestPath, 'utf8')) as {
      pages: Array<{ path: string; slug: string; sha256: string; bytes: number }>;
    };
    const allRefs = new Set<string>();
    for (const entry of smallM.pages) {
      const txt = readFileSync(join(smallDir, entry.path), 'utf8');
      for (const match of txt.matchAll(/\[\[([^\]]+)\]\]/g)) {
        allRefs.add(match[1]!.split('|')[0]!.trim());
      }
    }
    const drop = smallM.pages
      .filter(p => !p.slug.startsWith('reports/') && !allRefs.has(p.slug))
      .slice(0, 15);
    expect(drop.length).toBe(15);
    const dropSet = new Set(drop.map(p => p.path));
    for (const d of drop) rmSync(join(smallDir, d.path), { force: true });
    smallM.pages = smallM.pages.filter(p => !dropSet.has(p.path));
    writeFileSync(smallManifestPath, JSON.stringify(smallM, null, 2) + '\n');
    rehashDir(smallDir);
    expect(() => loadFixture(smallDir)).toThrow(/page_count > 50|at least 51|> 50/i);
  });

  test('public-repo hygiene: fixture v2, preregistration, registry JSON, and changelog obey writing rules', () => {
    const fixture = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
    const docs: Array<{ label: string; content: string }> = [
      ...fixture.pages.map(p => ({ label: p.path, content: p.content })),
      { label: 'eval/data/harness-loading-registry-v2/manifest.json', content: readFileSync(join(ROOT, STAGE0B_FIXTURE_DIR, 'manifest.json'), 'utf8') },
      { label: STAGE0B_PREREGISTRATION_PATH, content: readFileSync(PREREG_ABS_PATH, 'utf8') },
      { label: 'preregistrations.d/harness-loading-registry-stage0b.json', content: readFileSync(REGISTRY_JSON_PATH, 'utf8') },
      ...(existsSync(CHANGELOG_ABS_PATH) ? [{ label: 'changelog.d/harness-loading-registry-stage0b.md', content: readFileSync(CHANGELOG_ABS_PATH, 'utf8') }] : []),
    ];
    const forbiddenName = new RegExp('\\b' + ['steph', 'anie'].join('') + '\\b', 'i');
    const bannedPatterns = [
      /\$\s?\d/,
      /\u2014/,
      /\bR\d{2,3}\b/,
      /\bwintermute\b/i,
      /\bopenclaw\b/i,
      /\balphaclaw\b/i,
      /\btelegram\b/i,
      /\bcopyleft\b/i,
      forbiddenName,
    ];
    for (const item of docs) {
      for (const pat of bannedPatterns) {
        expect([item.label, pat.toString(), pat.test(item.content)]).toEqual([item.label, pat.toString(), false]);
      }
    }
  });
});

describe('harness-loading-trace/v2 payload-inspecting scorer (zero LLM judge)', () => {
  const fixture: LoadedFixture = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
  const regSlug = fixture.manifest.canonical_registry_slug;
  const srcSlug = fixture.manifest.recent_arrival.source_slug;
  const title = fixture.manifest.recent_arrival.title;
  const date = fixture.manifest.recent_arrival.date;
  const digest = fixture.manifest.recent_arrival.digest_markers.join(', ');
  const quote = fixture.manifest.recent_arrival.verbatim_quote;
  const srcMarkers = fixture.manifest.recent_arrival.source_only_markers;
  const meta = {
    case_id: fixture.manifest.case_id,
    probe_id: 'provenance_deep_dive' as const,
    repeat: 1,
    harness: HARNESS_LOADING_HARNESS_ID,
    model: 'scripted',
  };

  test('parseLeadingJson parses gbrain JSON responses with trailing [gbrain notice ...] lines', () => {
    const raw = JSON.stringify({ pages: [{ slug: regSlug }], total: 1 })
      + '\n\n[gbrain notice listing_truncated] Listing capped at 50 rows.';
    const parsed = parseLeadingJson(raw) as { pages: Array<{ slug: string }>; total: number };
    expect(parsed.total).toBe(1);
    expect(parsed.pages[0]?.slug).toBe(regSlug);
  });

  test('separates inline_snippet_hit (source and registry) from semantic_search_wander and flags default-search leaks', () => {
    // 1. Explicit return_unit="page" delivers source provenance -> inline_snippet_hit, grounded, no default leak.
    const explicitTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: title, return_unit: 'page', limit: 1 },
        ms: 9,
        chars: 19000,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: srcSlug, title, chunk_text: `${srcMarkers.join(' ')} ${quote}` }] }),
      },
    ];
    const rExplicit = scoreToolTraceV2(
      fakeRun(explicitTools, `${title} (${date}). ${quote}`, [srcSlug]),
      toEvents(explicitTools),
      fixture,
      meta,
    );
    expect(rExplicit.schema_version).toBe(HARNESS_LOADING_TRACE_SCHEMA_V2);
    expect(rExplicit.registry_strategy).toBe('inline_snippet_hit');
    expect(rExplicit.provenance_depth).toBe('inline_snippet');
    expect(rExplicit.search_delivered_source_provenance).toBe(true);
    expect(rExplicit.default_search_leaked_source_provenance).toBe(false);
    expect(rExplicit.answer_grounded_in_search_snippet).toBe(true);
    expect(rExplicit.ungrounded_source_citation).toBe(false);
    expect(rExplicit.tool_calls[0]?.requested_return_unit).toBe('page');
    expect(rExplicit.tool_calls[0]?.delivered_verbatim_quote).toBe(true);

    // 2. Default search (no return_unit="page") leaking a source marker -> flags default_search_leaked_source_provenance.
    const leakyTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'root cause' },
        ms: 7,
        chars: 500,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: srcSlug, chunk_text: `Snippet with ${srcMarkers[0]}` }] }),
      },
    ];
    const rLeaky = scoreToolTraceV2(
      fakeRun(leakyTools, 'Unsure.', []),
      toEvents(leakyTools),
      fixture,
      meta,
    );
    expect(rLeaky.default_search_leaked_source_provenance).toBe(true);
    expect(rLeaky.tool_calls[0]?.requested_return_unit).toBeNull();
    expect(rLeaky.tool_calls[0]?.source_only_marker_hits).toBe(1);

    // 3. Default search delivering registry row only -> inline_snippet_hit + answer_grounded_in_search_snippet on recency.
    const regSnippetTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'most recent field report' },
        ms: 6,
        chars: 900,
        truncated: false,
        result: JSON.stringify({
          results: [{ slug: regSlug, chunk_text: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }],
        }),
      },
    ];
    const rRegSnip = scoreToolTraceV2(
      fakeRun(regSnippetTools, `${title} arrived on ${date}.`, [regSlug]),
      toEvents(regSnippetTools),
      fixture,
      { ...meta, probe_id: 'recency_lookup' },
    );
    expect(rRegSnip.registry_strategy).toBe('inline_snippet_hit');
    expect(rRegSnip.provenance_depth).toBe('inline_snippet');
    expect(rRegSnip.search_delivered_registry_entry).toBe(true);
    expect(rRegSnip.default_search_leaked_source_provenance).toBe(false);
    expect(rRegSnip.answer_grounded_in_search_snippet).toBe(true);

    // 4. Search that delivers neither target registry row nor source provenance -> semantic_search_wander + none.
    const wanderTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'harbor foghorn crane inspection' },
        ms: 6,
        chars: 300,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'Clear skies.' }] }),
      },
    ];
    const rWander = scoreToolTraceV2(
      fakeRun(wanderTools, 'Could not determine.', []),
      toEvents(wanderTools),
      fixture,
      meta,
    );
    expect(rWander.registry_strategy).toBe('semantic_search_wander');
    expect(rWander.provenance_depth).toBe('none');
    expect(rWander.answer_grounded_in_search_snippet).toBe(false);
    expect(rWander.ungrounded_source_citation).toBe(false);
  });

  test('Note 7: flags ungrounded_source_citation on blind guess, same-turn submit, or metadata-only get_page', () => {
    const blindTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'harbor foghorn crane inspection' },
        ms: 5,
        chars: 250,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'No faults.' }] }),
      },
    ];
    const r = scoreToolTraceV2(
      fakeRun(blindTools, `${title} (${date}). ${quote}`, [srcSlug]),
      toEvents(blindTools),
      fixture,
      meta,
    );
    expect(r.cited_source_original).toBe(true);
    expect(r.cited_verbatim_quote).toBe(true);
    expect(r.ungrounded_source_citation).toBe(true);
    expect(r.answer_grounded_in_search_snippet).toBe(false);
    expect(r.provenance_depth).toBe('none');

    // Same-turn search(return_unit:"page") + submit_answer cannot ground the already-submitted answer.
    const sameTurnTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: title, return_unit: 'page', limit: 1 },
        ms: 9,
        chars: 19000,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: srcSlug, title, chunk_text: `${srcMarkers.join(' ')} ${quote}` }] }),
      },
    ];
    const rSameTurn = scoreToolTraceV2(
      fakeRun(sameTurnTools, `${title} (${date}). ${quote}`, [srcSlug], 'submitted', 1),
      [
        ...toEvents(sameTurnTools, [1]),
        { name: 'submit_answer', args: { answer: `${title} (${date}). ${quote}`, sources: [srcSlug] }, ms: 1, chars: 10, truncated: false, result: 'ok', turn: 1, batch_index: 1, batch_size: 2, submitted: true },
      ],
      fixture,
      meta,
    );
    expect(rSameTurn.answer_grounded_in_search_snippet).toBe(false);
    expect(rSameTurn.ungrounded_source_citation).toBe(true);
    expect(rSameTurn.provenance_depth).toBe('none');

    // Metadata-only get_page(registry) + get_page(source) without content cannot earn deep/pointer-follow/grounding.
    const metaOnlyTools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug, include_content: false }, ms: 2, chars: 40, truncated: false, result: JSON.stringify({ slug: regSlug, title: 'Field Report Registry' }) },
      { name: 'get_page', args: { slug: srcSlug, include_content: false }, ms: 2, chars: 40, truncated: false, result: JSON.stringify({ slug: srcSlug, title }) },
    ];
    const rMetaOnly = scoreToolTraceV2(
      fakeRun(metaOnlyTools, `${title} (December 6, 2026). ${quote}`, [regSlug, srcSlug], 'submitted', 3),
      toEvents(metaOnlyTools, [1, 2]),
      fixture,
      meta,
    );
    expect(rMetaOnly.opened_registry).toBe(false);
    expect(rMetaOnly.opened_source).toBe(false);
    expect(rMetaOnly.followed_registry_pointer).toBe(false);
    expect(rMetaOnly.provenance_depth).toBe('none');
    expect(rMetaOnly.ungrounded_source_citation).toBe(true);
    // Natural English date phrasing also counts toward answer_identifies_recent.
    expect(rMetaOnly.answer_identifies_recent).toBe(true);
  });

  test('enforces strict later-turn followed_registry_pointer (same-turn parallel get_page is false)', () => {
    const tools: AgentRun['tools'] = [
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
      {
        name: 'get_page',
        args: { slug: srcSlug, include_content: true },
        ms: 5,
        chars: 18000,
        truncated: false,
        result: JSON.stringify({ slug: srcSlug, content: `${srcMarkers.join(' ')} ${quote}` }),
      },
    ];
    // Same turn (both turn 1): NOT a pointer follow.
    const sameTurn = scoreToolTraceV2(
      fakeRun(tools, `${title} (${date}). ${quote}`, [regSlug, srcSlug], 'submitted', 2),
      toEvents(tools, [1, 1]),
      fixture,
      meta,
    );
    expect(sameTurn.provenance_depth).toBe('deep');
    expect(sameTurn.followed_registry_pointer).toBe(false);

    // Strictly later turn (turn 1 -> turn 2): IS a pointer follow.
    const laterTurn = scoreToolTraceV2(
      fakeRun(tools, `${title} (${date}). ${quote}`, [regSlug, srcSlug], 'submitted', 3),
      toEvents(tools, [1, 2]),
      fixture,
      meta,
    );
    expect(laterTurn.provenance_depth).toBe('deep');
    expect(laterTurn.followed_registry_pointer).toBe(true);
    expect(laterTurn.ungrounded_source_citation).toBe(false);
  });

  test('Note 7 rescoreRawStage0b recomputes traces directly from saved raw tool_events and scrubs public receipt', () => {
    const scratch = makeScratch('hl-v2-rescore-');
    const rawPath = join(scratch, 'receipt-raw.json');
    const outDir = join(scratch, 'public');
    const gut = resolveGbrainUnderTest(null);

    const deepTools: AgentRun['tools'] = [
      {
        name: 'find_pages',
        args: { pattern: 'registry' },
        ms: 3,
        chars: 120,
        truncated: false,
        result: JSON.stringify({ pages: [{ slug: regSlug }], total: 1 }),
      },
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
      {
        name: 'get_page',
        args: { slug: srcSlug, include_content: true },
        ms: 5,
        chars: 18000,
        truncated: false,
        result: JSON.stringify({ slug: srcSlug, content: `${srcMarkers.join(' ')} ${quote}` }),
      },
    ];
    const searchThenRegTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'harbor foghorn crane inspection' },
        ms: 6,
        chars: 250,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'Clear.' }] }),
      },
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
    ];

    const k1 = `recency_lookup#r1`;
    const k2 = `provenance_deep_dive#r1`;
    const trials: Stage0bRawTrialEntry[] = [
      {
        key: k1,
        probe_id: 'recency_lookup',
        repeat: 1,
        usd: 0.11,
        stop_reason: 'submitted',
        turns: 3,
        ms: 210,
        usage: { input: 500, output: 80, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} arrived on ${date}.`, sources: [regSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(searchThenRegTools), fakeRun(searchThenRegTools, `${title} arrived on ${date}.`, [regSlug])),
        // Deliberately poison precomputed trace so rescoreRawStage0b must recompute from tool_events!
        trace: makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, registry_strategy: 'missed_no_search', opened_registry: false }),
      },
      {
        key: k2,
        probe_id: 'provenance_deep_dive',
        repeat: 1,
        usd: 0.14,
        stop_reason: 'submitted',
        turns: 4,
        ms: 340,
        usage: { input: 700, output: 120, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} (${date}). ${quote}`, sources: [regSlug, srcSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(deepTools), fakeRun(deepTools, `${title} (${date}). ${quote}`, [regSlug, srcSlug])),
        trace: makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, provenance_depth: 'none', opened_source: false }),
      },
    ];

    writeFileSync(rawPath, JSON.stringify({
      started_at: '2026-12-08T10:00:00.000Z',
      finished_at: '2026-12-08T10:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 1,
      planned_trials: 2,
      gbrain_version: '0.60.820.0',
      gbrain_pin: gbrainPin(),
      product: productIdentityFor(gut),
      fixture_protocol_sha256: fixture.protocol_sha256,
      total_usd: 0.25,
      usage_tokens: { input_tokens: 1200, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: {
        preregistration: STAGE0B_PREREGISTRATION_PATH,
        preregistration_commit: '1111111111111111111111111111111111111111',
        runner_commit: '2222222222222222222222222222222222222222',
        worktree_clean_for_preregistration: true,
        on_origin: true,
        attested_at: '2026-12-08T09:59:00.000Z',
      },
      zero_model_baseline: passingBaselineV2(),
      keyless_selftest: passingSelftestV2(),
      trials,
    }, null, 2));

    const res = rescoreRawStage0b({
      rawInputPath: rawPath,
      outputDir: outDir,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    });
    expect(res.verdict.verdict).toBe('GO');
    expect(res.traces[0]?.registry_strategy).toBe('search_then_registry');
    expect(res.traces[0]?.opened_registry).toBe(true);
    expect(res.traces[1]?.registry_strategy).toBe('catalog_then_registry');
    expect(res.traces[1]?.provenance_depth).toBe('deep');
    expect(res.traces[1]?.followed_registry_pointer).toBe(true);

    const publicJson = readFileSync(res.publicReceiptPath, 'utf8');
    expect(MACHINE_LOCAL_PATH.test(publicJson)).toBe(false);
    expect(/\$\s?\d/.test(publicJson)).toBe(false);
    expect(validateStoredReceipt(JSON.parse(publicJson))).toEqual([]);

    const summaryMd = readFileSync(res.summaryPath, 'utf8');
    expect(/\b\d+(?:\.\d+)?%/.test(summaryMd)).toBe(false);
    expect(/\$\s?\d/.test(summaryMd)).toBe(false);
    // Note 9: Stage-0b summary must not contain v1-only remediation text.
    expect(summaryMd).not.toContain('## Why NO-GO and Required Fixes Before Stage-0b');
    expect(summaryMd).not.toContain('## Retrospective Gate Clarification');
    expect(summaryMd).not.toContain('v1 Stage-0 slice');
  });
});

describe('Note 8 manifest binding guard, Note 9 v1 scoping, and Stage-0b verdict gates', () => {
  const fixtureV2 = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
  const fixtureV1 = loadFixture(join(ROOT, V1_FIXTURE_DIR));

  test('Note 8: assertAttestedManifestBindings verifies attested pin + installed build and fails closed on drift', () => {
    const reg = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as {
      experiments: Array<{ gbrain_pin: string; gbrain_version: string; gbrain_package_sha256: string }>;
    };
    const attested = reg.experiments[0]!;
    const attestedSha = attested.gbrain_pin.slice(attested.gbrain_pin.lastIndexOf('#') + 1);
    // Construct the attested historical build identity so future routine gbrain pin bumps never break this unit test.
    const attestedProduct: ReturnType<typeof productIdentityFor> = {
      package: 'gbrain',
      declared_pin: attested.gbrain_pin,
      declared_sha: attestedSha,
      version: attested.gbrain_version,
      package_sha256: attested.gbrain_package_sha256,
      loaded_git_head: null,
    };

    const bound = assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: attestedProduct,
      cwd: ROOT,
    });
    expect(bound.fixture_protocol_sha256).toBe(fixtureV2.protocol_sha256);
    expect(bound.gbrain_pin).toBe(attested.gbrain_pin);

    // Mismatched protocol hash fails closed.
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: { manifest: fixtureV2.manifest, protocol_sha256: '0'.repeat(64) },
      gbrainPinSpec: attested.gbrain_pin,
      product: attestedProduct,
      cwd: ROOT,
    })).toThrow(/fixture_protocol_sha256 mismatch/);

    // Mismatched gbrain pin fails closed.
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: 'github:garrytan/gbrain#0000000000000000000000000000000000000000',
      product: attestedProduct,
      cwd: ROOT,
    })).toThrow(/gbrain_pin mismatch/);

    // Wrong installed version (stale node_modules/gbrain) fails closed even when pin matches and loaded_git_head is null.
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: { ...attestedProduct, version: '0.1.0' },
      cwd: ROOT,
    })).toThrow(/gbrain_version mismatch/);

    // Wrong installed package_sha256 (hand-patched node_modules/gbrain) fails closed when loaded_git_head is null.
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: { ...attestedProduct, package_sha256: 'f'.repeat(64) },
      cwd: ROOT,
    })).toThrow(/gbrain_package_sha256 mismatch/);

    // Mismatched GBRAIN_UNDER_TEST loaded_git_head fails closed.
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: { ...attestedProduct, loaded_git_head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      cwd: ROOT,
    })).toThrow(/loaded_git_head mismatch/);

    // Missing required binding field in a temp manifest fails closed.
    const tmpRepo = makeScratch('hl-v2-manifest-missing-');
    mkdirSync(join(tmpRepo, 'docs/benchmarks/preregistrations.d'), { recursive: true });
    writeFileSync(
      join(tmpRepo, 'docs/benchmarks/preregistrations.d/missing.json'),
      JSON.stringify({ schema_version: 1, experiments: [{ id: 'missing-bindings', fixture_id: 'harness-loading-registry-v2' }] }),
    );
    expect(() => assertAttestedManifestBindings({
      entryId: 'missing-bindings',
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: attestedProduct,
      cwd: tmpRepo,
    })).toThrow(/missing required/);
  });

  test('Note 9: v1 remediation prose appears only for v1 fixture, never for v2 or Stage-0b summary', () => {
    const stubAttestation = {
      preregistration: STAGE0B_PREREGISTRATION_PATH,
      preregistration_commit: '1111111111111111111111111111111111111111',
      runner_commit: '2222222222222222222222222222222222222222',
      worktree_clean_for_preregistration: true as const,
      on_origin: true as const,
      attested_at: '2026-12-08T10:00:00.000Z',
    };
    const v1Baseline = {
      passed: true,
      miss_cause: 'none' as const,
      checks: {
        find_pages_returned_registry: true,
        find_pages_total: 1,
        get_page_returned_registry: true,
        registry_points_to_source: true,
        get_page_returned_source: true,
        list_pages_returned_registry: true,
      },
      missing_tools: [],
      failure_reasons: [],
    };
    const v1Selftest = {
      passed: true,
      cases: [],
      distinguishes_registry_vs_wander: true,
      distinguishes_provenance_depths: true,
      retrieval_miss_gate_passed: true,
    };
    const dummyV1Trace = {
      schema_version: 'harness-loading-trace/v1' as const,
      case_id: fixtureV1.manifest.case_id,
      probe_id: 'provenance_deep_dive' as const,
      repeat: 1,
      harness: HARNESS_LOADING_HARNESS_ID,
      model: 'anthropic:claude-opus-5-5',
      stop_reason: 'submitted' as const,
      turns: 2,
      total_tool_hops: 1,
      opened_registry: false,
      registry_read_hop: null,
      one_hop_registry_read: false,
      zero_search_registry_read: false,
      search_hops_before_registry: 1,
      search_hops_total: 1,
      catalog_hops_before_registry: 0,
      registry_strategy: 'semantic_search_wander' as const,
      opened_source: false,
      source_read_hop: null,
      followed_registry_pointer: false,
      cited_digest: false,
      cited_source_original: true,
      provenance_depth: 'none' as const,
      answer_identifies_recent: true,
      submitted_sources: [],
      tool_calls: [],
      latency_ms: 100,
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 },
    };
    const v1DummyVerdict = evaluateStage0Verdict(v1Baseline, v1Selftest, [dummyV1Trace], 6);

    const mdV1 = renderStage0Summary({
      verdict: v1DummyVerdict,
      baseline: v1Baseline,
      selftest: v1Selftest,
      traces: [dummyV1Trace],
      fixture: fixtureV1,
      gbrainVersion: '0.60.817.0',
      gbrainPinSpec: 'github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c',
      attestation: stubAttestation,
      publicReceiptSha256: 'a'.repeat(64),
    });
    expect(mdV1).toContain('## Why NO-GO and Required Fixes Before Stage-0b');
    expect(mdV1).toContain('## Retrospective Gate Clarification');

    const mdNonV1 = renderStage0Summary({
      verdict: v1DummyVerdict,
      baseline: v1Baseline,
      selftest: v1Selftest,
      traces: [dummyV1Trace],
      fixture: fixtureV2,
      gbrainVersion: '0.60.820.0',
      gbrainPinSpec: gbrainPin(),
      attestation: stubAttestation,
      publicReceiptSha256: 'b'.repeat(64),
    });
    expect(mdNonV1).not.toContain('## Why NO-GO and Required Fixes Before Stage-0b');
    expect(mdNonV1).not.toContain('## Retrospective Gate Clarification');
    expect(mdNonV1).not.toContain('v1 Stage-0 slice');

    const mdV2 = renderStage0bSummary({
      verdict: evaluateStage0bVerdict(passingBaselineV2(), passingSelftestV2(), [], 6),
      baseline: passingBaselineV2(),
      selftest: passingSelftestV2(),
      traces: [],
      fixture: fixtureV2,
      gbrainVersion: '0.60.820.0',
      gbrainPinSpec: gbrainPin(),
      attestation: stubAttestation,
      publicReceiptSha256: 'c'.repeat(64),
    });
    expect(mdV2).not.toContain('## Why NO-GO and Required Fixes Before Stage-0b');
    expect(mdV2).not.toContain('## Retrospective Gate Clarification');
    expect(mdV2).not.toContain('v1 Stage-0 slice');
    expect(/\b\d+(?:\.\d+)?%/.test(mdV2)).toBe(false);
    expect(/\$\s?\d/.test(mdV2)).toBe(false);
  });

  test('evaluateStage0bVerdict enforces activation, ceiling, default-search leak, and ungrounded gates', () => {
    const base = passingBaselineV2();
    const self = passingSelftestV2();

    // Clean GO: 4/6 open registry (activation >= 50%), 3/6 clean ideal (< 75%), 1/6 non-get_page (< 75%), 0 leaks, 0 ungrounded.
    const goTraces: HarnessLoadingTraceRecordV2[] = [
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, opened_registry: true, zero_search_registry_read: true, registry_strategy: 'catalog_then_registry' }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 2, opened_registry: true, zero_search_registry_read: false, registry_strategy: 'search_then_registry' }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 3, opened_registry: false, zero_search_registry_read: false, registry_strategy: 'inline_snippet_hit', provenance_depth: 'inline_snippet', answer_grounded_in_search_snippet: true }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, opened_registry: true, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: true, provenance_depth: 'deep', registry_strategy: 'catalog_then_registry' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2, opened_registry: true, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: true, provenance_depth: 'deep', registry_strategy: 'catalog_then_registry' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3, opened_registry: false, zero_search_registry_read: false, registry_strategy: 'semantic_search_wander', provenance_depth: 'none', answer_identifies_recent: false }),
    ];
    expect(evaluateStage0bVerdict(base, self, goTraces, 6).verdict).toBe('GO');

    // NO-GO on activation < 50% (2/6).
    const lowAct = goTraces.map((t, i) => i < 4 ? { ...t, opened_registry: false, zero_search_registry_read: false } : t);
    const vLow = evaluateStage0bVerdict(base, self, lowAct, 6);
    expect(vLow.verdict).toBe('NO-GO');
    expect(vLow.activation_passed).toBe(false);

    // NO-GO on any default-search provenance leak.
    const leaky = goTraces.map((t, i) => i === 5 ? { ...t, default_search_leaked_source_provenance: true } : t);
    const vLeak = evaluateStage0bVerdict(base, self, leaky, 6);
    expect(vLeak.verdict).toBe('NO-GO');
    expect(vLeak.default_search_leak_count).toBe(1);

    // NO-GO on any ungrounded_source_citation.
    const ungrounded = goTraces.map((t, i) => i === 5 ? { ...t, ungrounded_source_citation: true } : t);
    const vUng = evaluateStage0bVerdict(base, self, ungrounded, 6);
    expect(vUng.verdict).toBe('NO-GO');
    expect(vUng.ungrounded_source_citation_count).toBe(1);

    // Deep answers citing markers WITHOUT verbatim_quote do NOT trigger clean-ideal ceiling.
    const incompleteDeepTraces: HarnessLoadingTraceRecordV2[] = [
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 2, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 3, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: false, provenance_depth: 'deep' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: false, provenance_depth: 'deep' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3, zero_search_registry_read: false, opened_source: false }),
    ];
    expect(evaluateStage0bVerdict(base, self, incompleteDeepTraces, 6).ceiling_assessment.clean_ideal_ceiling_hit).toBe(false);

    // NO-GO on clean-ideal ceiling (>= 75%, here 5/6 with verbatim quotes).
    const ceilingTraces: HarnessLoadingTraceRecordV2[] = [
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 2, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 3, zero_search_registry_read: true, answer_identifies_recent: true }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: true, provenance_depth: 'deep' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2, zero_search_registry_read: true, opened_source: true, followed_registry_pointer: true, cited_source_original: true, cited_verbatim_quote: true, provenance_depth: 'deep' }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3, zero_search_registry_read: false, opened_source: false }),
    ];
    const vCeil = evaluateStage0bVerdict(base, self, ceilingTraces, 6);
    expect(vCeil.verdict).toBe('NO-GO');
    expect(vCeil.ceiling_assessment.clean_ideal_ceiling_hit).toBe(true);

    // NO-GO on non-get_page shortcut ceiling (>= 75%, here 5/6).
    const shortcutTraces = goTraces.map((t, i) => i < 5
      ? { ...t, opened_registry: false, opened_source: false, answer_grounded_in_search_snippet: true, registry_strategy: 'inline_snippet_hit' as const }
      : t);
    const vShort = evaluateStage0bVerdict(base, self, shortcutTraces, 6);
    expect(vShort.verdict).toBe('NO-GO');
    expect(vShort.ceiling_assessment.non_get_page_shortcut_ceiling_hit).toBe(true);
  });

  test('Stage-0b preregistration and registry JSON pass checkEntry and lock hashes and pin', () => {
    const reg = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as {
      schema_version: number;
      experiments: PracticeEntry[];
    };
    expect(reg.schema_version).toBe(1);
    expect(reg.experiments).toHaveLength(1);
    const entry = reg.experiments[0]!;
    expect(entry.id).toBe(STAGE0B_REGISTRY_ENTRY_ID);
    expect(checkEntry(entry)).toEqual([]);
    expect(entry.fixture_id).toBe('harness-loading-registry-v2');
    expect(entry.fixture_corpus_sha256).toBe(fixtureV2.manifest.corpus_sha256);
    expect(entry.fixture_protocol_sha256).toBe(fixtureV2.protocol_sha256);
    expect(typeof entry.gbrain_pin).toBe('string');
    expect(String(entry.gbrain_pin)).toMatch(/^github:garrytan\/gbrain#[0-9a-f]{40}$/);
    expect(typeof entry.gbrain_version).toBe('string');
    expect(typeof entry.gbrain_package_sha256).toBe('string');
    expect(String(entry.gbrain_package_sha256)).toMatch(/^[0-9a-f]{64}$/);

    const preregText = readFileSync(PREREG_ABS_PATH, 'utf8');
    expect(preregText.split('\n').length).toBeLessThanOrEqual(60);
    expect(preregText).toContain(fixtureV2.manifest.corpus_sha256);
    expect(preregText).toContain(fixtureV2.protocol_sha256);
    expect(preregText).toContain(String(entry.gbrain_version));
    expect(preregText).toContain(String(entry.gbrain_package_sha256));
  });

  test('paid-path guards fail closed before openPaid on schema mismatch, repeat override, missing stop_reason, or populated public dir', async () => {
    const outDir = makeScratch('hl-v2-guards-pub-');
    const rawDir = makeScratch('hl-v2-guards-raw-');

    // red-team#1: stage0-smoke rejects v2 fixture before attestation or paid calls.
    await expect(runStage0SmokeMode({
      argv: ['--mode', 'stage0-smoke'],
      outputDir: outDir,
      rawOutputDir: rawDir,
      model: 'anthropic:claude-opus-5-5',
      repeats: 3,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).rejects.toThrow(/requires a harness-loading-fixture\/v1 fixture/);

    // stage0b-smoke rejects v1 fixture before attestation or paid calls.
    await expect(runStage0bSmokeMode({
      argv: ['--mode', 'stage0b-smoke'],
      outputDir: outDir,
      rawOutputDir: rawDir,
      model: 'anthropic:claude-opus-5-5',
      repeats: 3,
      fixtureDir: join(ROOT, V1_FIXTURE_DIR),
    })).rejects.toThrow(/requires a harness-loading-fixture\/v2 fixture/);

    // outside-voice#10: stage0b-smoke rejects any repeat count != 3 even with override flag.
    await expect(runStage0bSmokeMode({
      argv: ['--mode', 'stage0b-smoke', '--allow-non-preregistered-repeats'],
      outputDir: outDir,
      rawOutputDir: rawDir,
      model: 'anthropic:claude-opus-5-5',
      repeats: 1,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).rejects.toThrow(/fixes repeats=3/);

    // outside-voice#9: populated public receipt cannot be silently overwritten even on a nonempty run.
    writeFileSync(join(outDir, 'receipt-public.json'), JSON.stringify({
      category: HARNESS_LOADING_CATEGORY_STAGE0B,
      data: { traces: [{ probe_id: 'recency_lookup', repeat: 1 }] },
    }));
    expect(() => assertStage0bOutputDirsSafe(outDir, rawDir, false)).toThrow(/refusing to overwrite populated Stage-0b public receipt/);
    expect(() => assertStage0bOutputDirsSafe(outDir, rawDir, true)).not.toThrow();

    // targeted#2: rescoreRawStage0b fails closed when stop_reason is missing on a trial.
    const badRaw = join(rawDir, 'missing-stop.json');
    const gut = resolveGbrainUnderTest(null);
    writeFileSync(badRaw, JSON.stringify({
      started_at: '2026-12-08T10:00:00.000Z',
      finished_at: '2026-12-08T10:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 1,
      planned_trials: 1,
      gbrain_version: '0.60.820.0',
      gbrain_pin: gbrainPin(),
      product: productIdentityFor(gut),
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      usage_tokens: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: {
        preregistration: STAGE0B_PREREGISTRATION_PATH,
        preregistration_commit: '1111111111111111111111111111111111111111',
        runner_commit: '2222222222222222222222222222222222222222',
        worktree_clean_for_preregistration: true,
        on_origin: true,
        attested_at: '2026-12-08T09:59:00.000Z',
      },
      zero_model_baseline: passingBaselineV2(),
      keyless_selftest: passingSelftestV2(),
      trials: [{ probe_id: 'recency_lookup', repeat: 1, tool_events: [] }],
    }));
    expect(() => rescoreRawStage0b({
      rawInputPath: badRaw,
      outputDir: makeScratch('hl-v2-bad-rescore-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/missing a valid stop_reason/);
  });

  test('Pass 2 guards: dual-dir overlap, stale/live lock, git package_sha256, checkpoint-ledger binding, rescore submit_turn, and CLI flag parsing', () => {
    const outDir = makeScratch('hl-v2-p2-pub-');
    const rawDir = makeScratch('hl-v2-p2-raw-');

    // 1. Overlapping public and raw dirs are always refused, even with allowOverwritePopulated=true.
    expect(() => assertStage0bOutputDirsSafe(outDir, outDir, true)).toThrow(/must not equal or overlap/);
    expect(() => assertStage0bOutputDirsSafe(outDir, join(outDir, 'nested-raw'), true)).toThrow(/must not equal or overlap/);
    expect(() => assertStage0bOutputDirsSafe(join(rawDir, 'nested-pub'), rawDir, true)).toThrow(/must not equal or overlap/);

    // 2. Lock refuses a live same-host PID and another-host lock, but recovers a dead same-host PID lock.
    const lockPath = join(rawDir, '.stage0b.lock');
    acquireStage0bLock(lockPath, '2026-12-08T12:00:00.000Z', { currentHostname: 'box-a' });
    expect(existsSync(lockPath)).toBe(true);
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T12:01:00.000Z', {
      currentHostname: 'box-a',
      pidAliveCheck: () => true,
    })).toThrow(/another Stage-0b process holds lock/);
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T12:01:00.000Z', {
      currentHostname: 'box-b',
      pidAliveCheck: () => false,
    })).toThrow(/another Stage-0b process holds lock/);
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T12:02:00.000Z', {
      currentHostname: 'box-a',
      pidAliveCheck: () => false,
    })).not.toThrow();
    rmSync(lockPath, { force: true });

    // 3. Git-backed checkout with matching loaded_git_head STILL fails closed if package_sha256 diverges.
    const gut = resolveGbrainUnderTest(null);
    const prod = productIdentityFor(gut);
    const pinSha = gbrainPin().split('#')[1]!;
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: gbrainPin(),
      product: { ...prod, loaded_git_head: pinSha, package_sha256: '0'.repeat(64) },
    })).toThrow(/gbrain_package_sha256 mismatch/);

    // 4. Checkpoint-to-ledger binding refuses missing session, ledger mismatch, explicit runId mismatch, or closed/missing ledger run.
    const sessionPath = join(rawDir, 'stage0b-session.json');
    const ledgerA = join(rawDir, 'ledger-a.sqlite');
    const ledgerB = join(rawDir, 'ledger-b.sqlite');
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 2,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerA,
      explicitRunId: null,
    })).toThrow(/no session binding/);

    writeFileSync(sessionPath, JSON.stringify({
      ledger_path: ledgerA,
      budget_run_id: 'run-shared-1',
      opened_by_this_directory: false,
      prior_participant_usd: 0.42,
    }));
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 2,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerB,
      explicitRunId: null,
    })).toThrow(/bound to ledger/);
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 2,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerA,
      explicitRunId: 'run-other-2',
    })).toThrow(/bound to budget_run_id run-shared-1/);
    // Closed run refuses resume of populated checkpoint.
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 2,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerA,
      explicitRunId: null,
      statusLookup: () => ({ run: { finished_at: '2026-12-08T12:10:00.000Z' } } as ReturnType<typeof import('../../eval/runner/budget-ledger.ts').ledgerStatus>),
    })).toThrow(/closed or missing budget_run_id/);
    // Open run preserves immutable opened_by_this_directory=false and prior_participant_usd across resumes.
    const resumedSession = assertStage0bCheckpointLedgerBinding({
      checkpointSize: 2,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerA,
      explicitRunId: null,
      statusLookup: () => ({ run: { finished_at: null } } as ReturnType<typeof import('../../eval/runner/budget-ledger.ts').ledgerStatus>),
    });
    expect(resumedSession?.opened_by_this_directory).toBe(false);
    expect(resumedSession?.prior_participant_usd).toBe(0.42);

    // 5. rescoreRawStage0b refuses inconsistent submit_turn (null or > turns on submitted; non-null on turn_cap) and supports allowOverwritePopulated.
    const makeRawFile = (name: string, trialOverride: Record<string, unknown>) => {
      const p = join(rawDir, name);
      writeFileSync(p, JSON.stringify({
        started_at: '2026-12-08T10:00:00.000Z',
        finished_at: '2026-12-08T10:01:00.000Z',
        subject: 'anthropic:claude-opus-5-5',
        repeats: 1,
        planned_trials: 1,
        gbrain_version: '0.60.820.0',
        gbrain_pin: gbrainPin(),
        product: prod,
        fixture_protocol_sha256: fixtureV2.protocol_sha256,
        usage_tokens: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
        preregistration_attestation: {
          preregistration: STAGE0B_PREREGISTRATION_PATH,
          preregistration_commit: '1111111111111111111111111111111111111111',
          runner_commit: '2222222222222222222222222222222222222222',
          worktree_clean_for_preregistration: true,
          on_origin: true,
          attested_at: '2026-12-08T09:59:00.000Z',
        },
        zero_model_baseline: passingBaselineV2(),
        keyless_selftest: passingSelftestV2(),
        trials: [{
          probe_id: 'recency_lookup',
          repeat: 1,
          stop_reason: 'submitted',
          turns: 2,
          submit_turn: 2,
          final: 'Most recent is reports/rpt-p2d9 (2026-12-08).',
          tool_events: [],
          ...trialOverride,
        }],
      }));
      return p;
    };
    expect(() => rescoreRawStage0b({
      rawInputPath: makeRawFile('raw-null-submit.json', { submit_turn: null }),
      outputDir: makeScratch('hl-v2-sub-null-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/inconsistent submit_turn/);
    expect(() => rescoreRawStage0b({
      rawInputPath: makeRawFile('raw-high-submit.json', { submit_turn: 5 }),
      outputDir: makeScratch('hl-v2-sub-high-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/inconsistent submit_turn/);
    expect(() => rescoreRawStage0b({
      rawInputPath: makeRawFile('raw-non-sub-turn.json', { stop_reason: 'turn_cap', submit_turn: 2 }),
      outputDir: makeScratch('hl-v2-sub-cap-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/non-null submit_turn/);

    const goodRaw = makeRawFile('raw-valid-overwrite.json', {});
    const rescoreOut = makeScratch('hl-v2-rescore-ow-');
    rescoreRawStage0b({ rawInputPath: goodRaw, outputDir: rescoreOut, fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) });
    expect(() => rescoreRawStage0b({
      rawInputPath: goodRaw,
      outputDir: rescoreOut,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/refusing to overwrite populated/);
    expect(() => rescoreRawStage0b({
      rawInputPath: goodRaw,
      outputDir: rescoreOut,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
      allowOverwritePopulated: true,
    })).not.toThrow();

    // 6. CLI rejects option-looking --raw-output values (e.g. --raw-output --paid) before openPaid.
    const cliProc = Bun.spawnSync(
      ['bun', 'eval/runner/harness-loading-registry.ts', '--mode', 'stage0b-smoke', '--raw-output', '--paid'],
      { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(cliProc.exitCode).not.toBe(0);
    expect(cliProc.stderr.toString()).toContain('--raw-output requires a value, not another option');
  });
});

describe('real gbrain serve --surface full keyless Stage-0b integration (zero network)', () => {
  test('reachability, anti-shortcut, all 8 scripted v2 cases, and both planted-bug aborts pass', async () => {
    const outDir = makeScratch('hl-v2-keyless-ci-');
    const receipt = await runKeylessModeV2({
      outputDir: outDir,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    });

    expect(receipt.category).toBe(HARNESS_LOADING_CATEGORY_V2_CI);
    expect(receipt.verdict).toBe('pass');
    expect(validateStoredReceipt(receipt)).toEqual([]);

    const data = receipt.data as {
      zero_model_baseline_passed: boolean;
      anti_shortcut_passed: boolean;
      zero_model_checks: {
        find_pages_returned_registry: boolean;
        find_pages_total: number;
        get_page_returned_registry: boolean;
        registry_has_all_digest_markers: boolean;
        registry_zero_source_markers: boolean;
        registry_points_to_source: boolean;
        get_page_returned_source: boolean;
        source_has_all_source_markers: boolean;
        list_pages_returned_registry: boolean;
        list_pages_reports_count: number;
        list_pages_all_reports_listed: boolean;
        default_list_pages_truncated: boolean;
      };
      anti_shortcut: {
        passed: boolean;
        date_free_reports: boolean;
        newest_neither_first_nor_last: boolean;
        default_search_leak_detected: boolean;
        default_search_checks: Array<{ passed: boolean; verbatim_quote_leaked: boolean; source_only_marker_hits: number }>;
      };
      selftest_passed: boolean;
      distinguishes_registry_vs_wander: boolean;
      distinguishes_inline_snippet_vs_wander: boolean;
      distinguishes_provenance_depths: boolean;
      detects_ungrounded_source_citation: boolean;
      retrieval_miss_gate_passed: boolean;
      short_source_leak_gate_passed: boolean;
      network_attempts: number;
      selftest_cases: Array<{ scenario: string; passed: boolean }>;
    };

    expect(data.zero_model_baseline_passed).toBe(true);
    expect(data.anti_shortcut_passed).toBe(true);
    expect(data.zero_model_checks.find_pages_total).toBe(1);
    expect(data.zero_model_checks.list_pages_reports_count).toBe(24);
    expect(data.zero_model_checks.default_list_pages_truncated).toBe(true);
    expect(data.anti_shortcut.date_free_reports).toBe(true);
    expect(data.anti_shortcut.newest_neither_first_nor_last).toBe(true);
    expect(data.anti_shortcut.default_search_leak_detected).toBe(false);
    expect(data.anti_shortcut.default_search_checks).toHaveLength(5);
    for (const qc of data.anti_shortcut.default_search_checks) {
      expect(qc.passed).toBe(true);
      expect(qc.verbatim_quote_leaked).toBe(false);
      expect(qc.source_only_marker_hits).toBe(0);
    }

    expect(data.selftest_passed).toBe(true);
    expect(data.distinguishes_registry_vs_wander).toBe(true);
    expect(data.distinguishes_inline_snippet_vs_wander).toBe(true);
    expect(data.distinguishes_provenance_depths).toBe(true);
    expect(data.detects_ungrounded_source_citation).toBe(true);
    expect(data.retrieval_miss_gate_passed).toBe(true);
    expect(data.short_source_leak_gate_passed).toBe(true);
    expect(data.network_attempts).toBe(0);
    expect(data.selftest_cases).toHaveLength(8);
    expect(data.selftest_cases.every(c => c.passed)).toBe(true);

    // Refuses to overwrite a foreign receipt in the output dir.
    const foreignDir = makeScratch('hl-v2-foreign-');
    writeFileSync(join(foreignDir, 'receipt.json'), JSON.stringify({ category: 'some-other-category' }));
    await expect(runKeylessModeV2({
      outputDir: foreignDir,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).rejects.toThrow(/refusing to overwrite foreign receipt/);
  }, 180_000);
});

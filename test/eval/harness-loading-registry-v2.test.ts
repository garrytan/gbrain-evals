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
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkFixtureV2 } from '../../eval/generators/harness-loading-registry-v2-gen.ts';
import { BudgetRun, closeRun, initLedger, readLedger } from '../../eval/runner/budget-ledger.ts';
import { HarnessError, runAgent, type AgentRun, type Arm, type ToolCallEvent } from '../../eval/runner/cat40/loop.ts';
import type { productIdentityFor } from '../../eval/runner/gbrain-under-test.ts';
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
  appendStage0bCheckpoint,
  assertAttestedManifestBindings,
  assertNoUnreconciledInflightTrial,
  assertPathNotSymlink,
  assertPublicReceiptNoSpendLeak,
  assertRawOutputDirNotUnignoredInRepo,
  assertStage0bBaselineFailureSafe,
  assertStage0bCheckpointLedgerBinding,
  assertStage0bOutputDirsSafe,
  assertStage0bRunnerTreeMatchesSession,
  buildStage0bRunAgentConfig,
  canonicalizePath,
  clearStage0bInflightMarker,
  computeParticipantCommittedUsd,
  evaluateStage0bVerdict,
  extractSubmitTurn,
  HARNESS_LOADING_CATEGORY_STAGE0B,
  HARNESS_LOADING_CATEGORY_V2_CI,
  HARNESS_LOADING_TRACE_SCHEMA_V2,
  loadStage0bCheckpoint,
  parseLeadingJson,
  pathsOverlap,
  planStage0bResume,
  readStage0bPriorBudgetSession,
  reconcileStage0bLedgerSpend,
  recordStage0bSessionOpen,
  recoverStage0bInterruptedFinalization,
  releaseStage0bLock,
  renderStage0bSummary,
  rescoreRawStage0b,
  runKeylessModeV2,
  runStage0bSmokeMode,
  scoreStage0bRawTrialEntry,
  scoreToolTraceV2,
  serializeRawToolEvents,
  STAGE0B_FIXTURE_DIR,
  STAGE0B_INFLIGHT_FILE,
  STAGE0B_PREREGISTRATION_PATH,
  STAGE0B_REGISTRY_ENTRY_ID,
  stage0bLockPathForDir,
  writeStage0bInflightMarker,
  type HarnessLoadingTraceRecordV2,
  type KeylessSelfTestV2Result,
  type Stage0bRawTrialEntry,
  type Stage0bSessionRecord,
  type ZeroModelBaselineV2Result,
} from '../../eval/runner/harness-loading-v2.ts';
import { checkEntry, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { MACHINE_LOCAL_PATH, sourceTreeIdentity, validateStoredReceipt } from '../../eval/runner/receipt.ts';
import { warnOnDashes, warnOnRuleCodes } from '../support/wording.ts';

const ROOT = resolve(import.meta.dir, '../..');
const REGISTRY_JSON_PATH = join(ROOT, 'docs/benchmarks/preregistrations.d/harness-loading-registry-stage0b.json');
const PREREG_ABS_PATH = join(ROOT, STAGE0B_PREREGISTRATION_PATH);
const CHANGELOG_ABS_PATH = join(ROOT, 'changelog.d/harness-loading-registry-stage0b.md');

const realFetch = globalThis.fetch;
const networkCalls: string[] = [];
const scratchDirs: string[] = [];

function trialId(probeId: string, repeat: number): string {
  return `${probeId}#r${repeat}`;
}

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

function loadAttestedBuildIdentity(): {
  gbrain_pin: string;
  gbrain_version: string;
  gbrain_package_sha256: string;
  sha: string;
  product: ReturnType<typeof productIdentityFor>;
} {
  const reg = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as {
    experiments: Array<{ gbrain_pin: string; gbrain_version: string; gbrain_package_sha256: string }>;
  };
  const attested = reg.experiments[0]!;
  const sha = attested.gbrain_pin.slice(attested.gbrain_pin.lastIndexOf('#') + 1);
  return {
    ...attested,
    sha,
    product: {
      package: 'gbrain',
      declared_pin: attested.gbrain_pin,
      declared_sha: sha,
      version: attested.gbrain_version,
      package_sha256: attested.gbrain_package_sha256,
      loaded_git_head: null,
    },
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
    post_registry_pointer_search_leak: false,
    answer_grounded_in_search_snippet: false,
    ungrounded_source_citation: false,
    submitted_answer_nonempty: true,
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

  test('public-repo hygiene: fixture v2, preregistration, registry JSON, and changelog hold no spending or private names; em dashes and rule codes warn', () => {
    const fixture = loadFixture(join(ROOT, STAGE0B_FIXTURE_DIR));
    const docs: Array<{ label: string; content: string }> = [
      ...fixture.pages.map(p => ({ label: `${STAGE0B_FIXTURE_DIR}/${p.path}`, content: p.content })),
      { label: 'eval/data/harness-loading-registry-v2/manifest.json', content: readFileSync(join(ROOT, STAGE0B_FIXTURE_DIR, 'manifest.json'), 'utf8') },
      { label: STAGE0B_PREREGISTRATION_PATH, content: readFileSync(PREREG_ABS_PATH, 'utf8') },
      { label: 'docs/benchmarks/preregistrations.d/harness-loading-registry-stage0b.json', content: readFileSync(REGISTRY_JSON_PATH, 'utf8') },
      ...(existsSync(CHANGELOG_ABS_PATH) ? [{ label: 'changelog.d/harness-loading-registry-stage0b.md', content: readFileSync(CHANGELOG_ABS_PATH, 'utf8') }] : []),
    ];
    const forbiddenName = new RegExp('\\b' + ['steph', 'anie'].join('') + '\\b', 'i');
    const bannedPatterns = [
      /\$\s?\d/,
      /\bwintermute\b/i,
      /\bopenclaw\b/i,
      /\balphaclaw\b/i,
      /\btelegram\b/i,
      /\bcopyleft\b/i,
      forbiddenName,
    ];
    for (const item of docs) {
      warnOnDashes(item.label, item.content);
      warnOnRuleCodes(item.label, item.content);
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
    const attested = loadAttestedBuildIdentity();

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
    const wanderTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'harbor foghorn crane inspection' },
        ms: 6,
        chars: 250,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'Clear.' }] }),
      },
    ];

    const k1 = trialId('recency_lookup', 1);
    const k2 = trialId('provenance_deep_dive', 1);
    const k3 = trialId('recency_lookup', 2);
    const k4 = trialId('recency_lookup', 3);
    const k5 = trialId('provenance_deep_dive', 2);
    const k6 = trialId('provenance_deep_dive', 3);
    const trials: Stage0bRawTrialEntry[] = [
      // recency_lookup r1..r3: 2 search_then_registry + 1 wander (keeps clean_ideal < 75%, activation >= 50%)
      {
        key: k1,
        probe_id: 'recency_lookup',
        repeat: 1,
        usd: 0.11,
        stop_reason: 'submitted',
        turns: 3,
        submit_turn: 3,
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
        submit_turn: 4,
        ms: 340,
        usage: { input: 700, output: 120, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} (${date}). ${quote}`, sources: [regSlug, srcSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(deepTools), fakeRun(deepTools, `${title} (${date}). ${quote}`, [regSlug, srcSlug])),
        trace: makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, provenance_depth: 'none', opened_source: false }),
      },
      {
        key: k3,
        probe_id: 'recency_lookup',
        repeat: 2,
        usd: 0.11,
        stop_reason: 'submitted',
        turns: 3,
        submit_turn: 3,
        ms: 200,
        usage: { input: 500, output: 80, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} arrived on ${date}.`, sources: [regSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(searchThenRegTools), fakeRun(searchThenRegTools, `${title} arrived on ${date}.`, [regSlug])),
        trace: makeTraceV2({ probe_id: 'recency_lookup', repeat: 2 }),
      },
      {
        key: k4,
        probe_id: 'recency_lookup',
        repeat: 3,
        usd: 0.08,
        stop_reason: 'submitted',
        turns: 2,
        submit_turn: 2,
        ms: 150,
        usage: { input: 300, output: 60, cache_read: 0, cache_write: 0 },
        final: { answer: 'Unable to determine the most recent report.', sources: [] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(wanderTools), fakeRun(wanderTools, 'Unable to determine the most recent report.', [])),
        trace: makeTraceV2({ probe_id: 'recency_lookup', repeat: 3 }),
      },
      {
        key: k5,
        probe_id: 'provenance_deep_dive',
        repeat: 2,
        usd: 0.14,
        stop_reason: 'submitted',
        turns: 4,
        submit_turn: 4,
        ms: 320,
        usage: { input: 700, output: 120, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} (${date}). ${quote}`, sources: [regSlug, srcSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(deepTools), fakeRun(deepTools, `${title} (${date}). ${quote}`, [regSlug, srcSlug])),
        trace: makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2 }),
      },
      {
        key: k6,
        probe_id: 'provenance_deep_dive',
        repeat: 3,
        usd: 0.08,
        stop_reason: 'submitted',
        turns: 2,
        submit_turn: 2,
        ms: 150,
        usage: { input: 300, output: 60, cache_read: 0, cache_write: 0 },
        final: { answer: 'Could not locate provenance details.', sources: [] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(wanderTools), fakeRun(wanderTools, 'Could not locate provenance details.', [])),
        trace: makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3 }),
      },
    ];

    writeFileSync(rawPath, JSON.stringify({
      started_at: '2026-12-08T10:00:00.000Z',
      finished_at: '2026-12-08T10:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 3,
      planned_trials: 6,
      gbrain_version: attested.gbrain_version,
      gbrain_pin: attested.gbrain_pin,
      product: attested.product,
      fixture_protocol_sha256: fixture.protocol_sha256,
      total_usd: 0.66,
      usage_tokens: { input_tokens: 3000, output_tokens: 520, cache_read_tokens: 0, cache_write_tokens: 0 },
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

    const attested = loadAttestedBuildIdentity();
    const mdNonV1 = renderStage0Summary({
      verdict: v1DummyVerdict,
      baseline: v1Baseline,
      selftest: v1Selftest,
      traces: [dummyV1Trace],
      fixture: fixtureV2,
      gbrainVersion: attested.gbrain_version,
      gbrainPinSpec: attested.gbrain_pin,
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
      gbrainVersion: attested.gbrain_version,
      gbrainPinSpec: attested.gbrain_pin,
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
    const attested = loadAttestedBuildIdentity();
    writeFileSync(badRaw, JSON.stringify({
      started_at: '2026-12-08T10:00:00.000Z',
      finished_at: '2026-12-08T10:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 3,
      planned_trials: 6,
      gbrain_version: attested.gbrain_version,
      gbrain_pin: attested.gbrain_pin,
      product: attested.product,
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
    // Note 12: uses the attested historical build identity so future routine gbrain pin bumps never break this test.
    const attested = loadAttestedBuildIdentity();
    const prod = attested.product;
    expect(() => assertAttestedManifestBindings({
      entryId: STAGE0B_REGISTRY_ENTRY_ID,
      fixture: fixtureV2,
      gbrainPinSpec: attested.gbrain_pin,
      product: { ...prod, loaded_git_head: attested.sha, package_sha256: '0'.repeat(64) },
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
        repeats: 3,
        planned_trials: 6,
        gbrain_version: attested.gbrain_version,
        gbrain_pin: attested.gbrain_pin,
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
          final: { answer: 'Most recent is reports/rpt-m4q7 (2026-12-06).', sources: [] },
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

  test('Note 1: buildStage0bRunAgentConfig enables classifyStops and aborts on HarnessError without returning tool-error text', async () => {
    let modelTurnsSeen = 0;
    const deadArm: Arm = {
      name: 'dead-mcp',
      tools: () => [{ name: 'get_page', description: 'Read page', input_schema: { type: 'object', properties: { slug: { type: 'string' } } } }],
      call: async () => {
        throw new HarnessError('MCP transport closed before tools/call');
      },
      systemHint: () => 'dead arm',
      writeTools: () => [],
    };
    const cfg = buildStage0bRunAgentConfig({
      model: 'claude-opus-5-5',
      system: 'test system',
      user: 'Which report arrived most recently?',
      arm: deadArm,
      onToolEvent: () => {},
      scripted: history => {
        modelTurnsSeen++;
        if (history.length === 0) return { name: 'get_page', args: { slug: 'reports/registry', include_content: true } };
        return { name: 'submit_answer', args: { answer: 'Should never reach turn 2', sources: [] } };
      },
    });
    expect(cfg.classifyStops).toBe(true);
    const run = await runAgent(cfg);
    expect(run.stop).toBe('harness_error');
    expect(run.final).toBeNull();
    expect(run.error).toContain('MCP transport closed');
    expect(modelTurnsSeen).toBe(1);
  });

  test('Note 2: in-flight trial intent marker halts unreconciled crashes and clears post-checkpoint remnants', () => {
    const dir = makeScratch('hl-v2-inflight-');
    const inflightPath = join(dir, STAGE0B_INFLIGHT_FILE);
    const done = new Map<string, Stage0bRawTrialEntry>();

    // Absent marker is clean.
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done })).not.toThrow();

    const inflightTrialId = trialId('recency_lookup', 1);
    const dispId1 = 'dispatch-inflight-1';
    // Unreconciled in-flight marker (not in checkpoint) fails closed.
    writeStage0bInflightMarker(inflightPath, {
      key: inflightTrialId,
      dispatch_id: dispId1,
      probe_id: 'recency_lookup',
      repeat: 1,
      subject: 'anthropic:claude-opus-5-5',
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      budget_run_id: 'run-inflight-1',
      participant: '1234-abcd1234',
      started_at: '2026-12-08T13:00:00.000Z',
    });
    expect(existsSync(inflightPath)).toBe(true);
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done })).toThrow(/unreconciled in-flight Stage-0b trial "recency_lookup#r1"/);
    expect(existsSync(inflightPath)).toBe(true);

    // Checkpoint row from a different dispatch/run MUST NOT clear the marker.
    done.set(inflightTrialId, {
      key: inflightTrialId,
      dispatch_id: 'dispatch-other-attempt',
      budget_run_id: 'run-other-attempt',
      subject: 'anthropic:claude-opus-5-5',
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      probe_id: 'recency_lookup',
      repeat: 1,
      usd: 0.1,
      stop_reason: 'submitted',
      turns: 2,
      submit_turn: 2,
      ms: 50,
      usage: { input: 10, output: 10, cache_read: 0, cache_write: 0 },
      final: { answer: 'Outer Breakwater Relay Timing Audit (2026-12-06).', sources: ['reports/registry'] },
      text: null,
      error: null,
      tool_events: [],
      trace: makeTraceV2({ probe_id: 'recency_lookup', repeat: 1 }),
    });
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done, expectedBudgetRunId: 'run-inflight-1' })).toThrow(/does not match checkpoint entry/);
    expect(existsSync(inflightPath)).toBe(true);

    // Mismatched expected session budget_run_id fails closed too.
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done, expectedBudgetRunId: 'run-session-other' })).toThrow(/not session budget_run_id/);
    expect(existsSync(inflightPath)).toBe(true);

    // Only when key, dispatch_id, budget_run_id, subject, and protocol all match is the stale marker cleared.
    done.set(inflightTrialId, {
      ...done.get(inflightTrialId)!,
      dispatch_id: dispId1,
      budget_run_id: 'run-inflight-1',
    });
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done, expectedBudgetRunId: 'run-inflight-1' })).not.toThrow();
    expect(existsSync(inflightPath)).toBe(false);

    // Corrupt marker JSON fails closed.
    writeFileSync(inflightPath, '{not valid json');
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath, checkpointDone: done })).toThrow(/corrupt Stage-0b in-flight trial marker/);
    clearStage0bInflightMarker(inflightPath);
    expect(existsSync(inflightPath)).toBe(false);
  });

  test('Notes 3 & 13c: strict checkpoint validation rejects duplicates/malformed lines and rescores cached tool_events', () => {
    const dir = makeScratch('hl-v2-ckpt-');
    const attested = loadAttestedBuildIdentity();
    const regSlug = fixtureV2.manifest.canonical_registry_slug;
    const srcSlug = fixtureV2.manifest.recent_arrival.source_slug;
    const title = fixtureV2.manifest.recent_arrival.title;
    const date = fixtureV2.manifest.recent_arrival.date;
    const digest = fixtureV2.manifest.recent_arrival.digest_markers.join(', ');

    const regTools: AgentRun['tools'] = [
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
    ];
    const makeRow = (probeId: 'recency_lookup' | 'provenance_deep_dive', repeat: number): Stage0bRawTrialEntry => ({
      key: trialId(probeId, repeat),
      trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2,
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      subject: 'anthropic:claude-opus-5-5',
      gbrain_pin: attested.gbrain_pin,
      gbrain_version: attested.gbrain_version,
      probe_id: probeId,
      repeat,
      usd: 0.05,
      stop_reason: 'submitted',
      turns: 2,
      submit_turn: 2,
      ms: 40,
      usage: { input: 100, output: 20, cache_read: 0, cache_write: 0 },
      final: { answer: `${title} (${date}).`, sources: [regSlug] },
      text: null,
      error: null,
      tool_events: serializeRawToolEvents(toEvents(regTools), fakeRun(regTools, `${title} (${date}).`, [regSlug])),
      // Deliberately poisoned cached trace to prove Note 13c rescores from tool_events!
      trace: makeTraceV2({ probe_id: probeId, repeat, opened_registry: false, registry_strategy: 'missed_no_search' }),
    });

    const commonOpts = {
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
    };

    // Duplicate key in journal fails closed.
    const dupPath = join(dir, 'dup.jsonl');
    const row1 = makeRow('recency_lookup', 1);
    writeFileSync(dupPath, JSON.stringify(row1) + '\n' + JSON.stringify(row1) + '\n');
    expect(() => loadStage0bCheckpoint({ checkpointPath: dupPath, ...commonOpts })).toThrow(/duplicate Stage-0b checkpoint trial "recency_lookup#r1"/);

    // Malformed interior JSON line fails closed.
    const badInteriorPath = join(dir, 'bad-interior.jsonl');
    const row2 = makeRow('recency_lookup', 2);
    writeFileSync(badInteriorPath, JSON.stringify(row1) + '\n{corrupt\n' + JSON.stringify(row2) + '\n');
    expect(() => loadStage0bCheckpoint({ checkpointPath: badInteriorPath, ...commonOpts })).toThrow(/malformed JSON in Stage-0b checkpoint.*:2/);

    // Blank interior line fails closed.
    const blankInteriorPath = join(dir, 'blank-interior.jsonl');
    writeFileSync(blankInteriorPath, JSON.stringify(row1) + '\n\n' + JSON.stringify(row2) + '\n');
    expect(() => loadStage0bCheckpoint({ checkpointPath: blankInteriorPath, ...commonOpts })).toThrow(/malformed blank line.*:2/);

    // Unterminated final line (missing trailing newline) fails closed even when JSON parses, and append also refuses it.
    const unterminatedValidPath = join(dir, 'unterminated-valid.jsonl');
    writeFileSync(unterminatedValidPath, JSON.stringify(row1));
    expect(() => loadStage0bCheckpoint({ checkpointPath: unterminatedValidPath, ...commonOpts })).toThrow(/unterminated final line/);
    expect(() => appendStage0bCheckpoint(unterminatedValidPath, new Map(), row2)).toThrow(/does not end with a newline/);

    const unterminatedTruncPath = join(dir, 'unterminated-trunc.jsonl');
    writeFileSync(unterminatedTruncPath, JSON.stringify(row1) + '\n{"probe_id":"recency_lookup"');
    expect(() => loadStage0bCheckpoint({ checkpointPath: unterminatedTruncPath, ...commonOpts })).toThrow(/unterminated final line/);

    // Terminated malformed trailing JSON line fails closed with line number.
    const badTailPath = join(dir, 'bad-tail.jsonl');
    writeFileSync(badTailPath, JSON.stringify(row1) + '\n{"probe_id":"recency_lookup"\n');
    expect(() => loadStage0bCheckpoint({ checkpointPath: badTailPath, ...commonOpts })).toThrow(/malformed JSON in Stage-0b checkpoint.*:2/);

    // Valid journal rescores poisoned cached traces directly from tool_events (Note 13c), and append refuses duplicates.
    const validPath = join(dir, 'valid.jsonl');
    const done = new Map<string, Stage0bRawTrialEntry>();
    appendStage0bCheckpoint(validPath, done, row1);
    expect(() => appendStage0bCheckpoint(validPath, done, row1)).toThrow(/refusing to append duplicate/);

    const reloaded = loadStage0bCheckpoint({ checkpointPath: validPath, ...commonOpts });
    expect(reloaded.size).toBe(1);
    expect(reloaded.get('recency_lookup#r1')?.trace.opened_registry).toBe(true);
    expect(reloaded.get('recency_lookup#r1')?.trace.registry_strategy).toBe('direct_one_hop');

    const plan = planStage0bResume({ fixture: fixtureV2, checkpointDone: reloaded, subjectCanonical: 'anthropic:claude-opus-5-5', repeats: 3 });
    expect(plan.needsLiveDispatch).toBe(true);
    expect(plan.missingTrials).toHaveLength(5);
    expect(plan.traces[0]?.opened_registry).toBe(true);
    expect(plan.traces[0]?.registry_strategy).toBe('direct_one_hop');
  });

  test('Notes 4 & 5: shared-budget crash attribution persists participant IDs immediately and zero-call finalizer allows closed run when all 6 trials are checkpointed', () => {
    const dir = makeScratch('hl-v2-ledger-');
    const ledgerPath = join(dir, 'budget.sqlite');
    const sessionPath = join(dir, 'stage0b-session.json');
    initLedger({ ledgerPath, programCapUsd: 50, reason: 'keyless stage0b test' });

    // Parent/shared run opened by another coordinator; worker joins twice (attempt 1 crashes with unsettled reservation; attempt 2 settles) while sibling worker also spends.
    const opener = BudgetRun.open({ runner: 'shared-coordinator', budgetUsd: 10, ledgerPath });
    const workerAttempt1 = BudgetRun.join({ runId: opener.runId, ledgerPath });
    const siblingWorker = BudgetRun.join({ runId: opener.runId, ledgerPath });

    // Worker persists participant ID immediately on open before any trial runs.
    const sess1 = recordStage0bSessionOpen({
      sessionFilePath: sessionPath,
      existingSession: null,
      ledgerPath,
      budgetRunId: opener.runId,
      participant: workerAttempt1.participant,
    });
    expect(sess1.opened_by_this_directory).toBe(false);
    expect(sess1.participant_ids).toEqual([workerAttempt1.participant!]);

    // Attempt 1 settles one call (0.18) and crashes with one unsettled reservation (0.22) without updating prior_participant_usd.
    const r1a = workerAttempt1.reserve(0.25, 'worker-a1-t1');
    workerAttempt1.settle(r1a, { usd: 0.18, input_tokens: 100, output_tokens: 20 });
    workerAttempt1.reserve(0.22, 'worker-a1-crashed-inflight');

    // Sibling worker spends 1.50 on the same shared run (must NOT be attributed to this directory).
    const sibRes = siblingWorker.reserve(1.50, 'sibling-worker');
    siblingWorker.settle(sibRes, { usd: 1.50, input_tokens: 500, output_tokens: 100 });
    siblingWorker.close({ finish: false });

    // Worker resumes on attempt 2, joining with a fresh participant ID.
    const existing = assertStage0bCheckpointLedgerBinding({
      checkpointSize: 1,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: opener.runId,
    });
    expect(existing?.participant_ids).toEqual([workerAttempt1.participant!]);

    const workerAttempt2 = BudgetRun.join({ runId: opener.runId, ledgerPath });
    const sess2 = recordStage0bSessionOpen({
      sessionFilePath: sessionPath,
      existingSession: existing,
      ledgerPath,
      budgetRunId: opener.runId,
      participant: workerAttempt2.participant,
    });
    expect(sess2.participant_ids).toEqual([workerAttempt1.participant!, workerAttempt2.participant!]);

    const r2a = workerAttempt2.reserve(0.30, 'worker-a2-t2');
    workerAttempt2.settle(r2a, { usd: 0.27, input_tokens: 120, output_tokens: 30 });
    const sum2 = workerAttempt2.close({ finish: false });

    // Reconciled spend for this shared worker includes attempt 1 settled (0.18) + attempt 1 unsettled reservation (0.22) + attempt 2 settled (0.27) = 0.67, excluding sibling's 1.50!
    expect(computeParticipantCommittedUsd(ledgerPath, opener.runId, sess2.participant_ids!)).toBeCloseTo(0.67, 6);
    const reconciled = reconcileStage0bLedgerSpend({ ledgerPath, session: sess2, currentAttemptUsd: sum2.actual_usd });
    expect(reconciled.reconciledRunUsd).toBeCloseTo(0.67, 6);
    expect(reconciled.sharedRunCommittedUsd).toBeCloseTo(2.17, 6);

    // Note 4: once the ledger run closes, live dispatch (allowClosedRun=false) is still refused,
    // while zero-call finalization (allowClosedRun=true when all 6 trials are checkpointed) is allowed!
    closeRun(ledgerPath, opener.runId);
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 6,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: opener.runId,
      allowClosedRun: false,
    })).toThrow(/closed or missing budget_run_id/);
    const finalizedSession = assertStage0bCheckpointLedgerBinding({
      checkpointSize: 6,
      sessionFilePath: sessionPath,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: opener.runId,
      allowClosedRun: true,
    });
    expect(finalizedSession?.budget_run_id).toBe(opener.runId);

    // Verify planStage0bResume reports needsLiveDispatch=false when all 6 trials exist in checkpoint.
    const fullDone = new Map<string, Stage0bRawTrialEntry>();
    for (const probe of fixtureV2.manifest.probes) {
      for (let repeat = 1; repeat <= 3; repeat++) {
        const key = `${probe.probe_id}#r${repeat}`;
        fullDone.set(key, {
          key,
          probe_id: probe.probe_id,
          repeat,
          usd: 0.1,
          stop_reason: 'submitted',
          turns: 2,
          submit_turn: 2,
          ms: 20,
          usage: { input: 50, output: 10, cache_read: 0, cache_write: 0 },
          final: { answer: 'Answer text.', sources: [] },
          text: null,
          error: null,
          tool_events: [],
          trace: makeTraceV2({ probe_id: probe.probe_id, repeat }),
        });
      }
    }
    const zeroCallPlan = planStage0bResume({
      fixture: fixtureV2,
      checkpointDone: fullDone,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      repeats: 3,
    });
    expect(zeroCallPlan.needsLiveDispatch).toBe(false);
    expect(zeroCallPlan.missingTrials).toHaveLength(0);
    expect(zeroCallPlan.traces).toHaveLength(6);
  });

  test('Notes 6, 7, 8, 10, 13a, 13b: rescore frozen denominator/subject/lock, empty submission NO-GO, probe-specific shortcut ceiling, post-registry search diagnostic, and scoped dollar guard', () => {
    const dir = makeScratch('hl-v2-notes-678-');
    const attested = loadAttestedBuildIdentity();
    const regSlug = fixtureV2.manifest.canonical_registry_slug;
    const srcSlug = fixtureV2.manifest.recent_arrival.source_slug;
    const title = fixtureV2.manifest.recent_arrival.title;
    const date = fixtureV2.manifest.recent_arrival.date;
    const digest = fixtureV2.manifest.recent_arrival.digest_markers.join(', ');
    const quote = fixtureV2.manifest.recent_arrival.verbatim_quote;
    const srcMarkers = fixtureV2.manifest.recent_arrival.source_only_markers;
    const base = passingBaselineV2();
    const self = passingSelftestV2();

    // Note 7: empty/whitespace submitted answers do not count as completed or GO.
    const emptySubmitTools: AgentRun['tools'] = [
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
    ];
    const emptyRec = scoreToolTraceV2(
      fakeRun(emptySubmitTools, '   \n\t  ', [regSlug], 'submitted', 2),
      toEvents(emptySubmitTools),
      fixtureV2,
      { case_id: fixtureV2.manifest.case_id, probe_id: 'recency_lookup', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: 'anthropic:claude-opus-5-5' },
    );
    expect(emptyRec.stop_reason).toBe('submitted');
    expect(emptyRec.submitted_answer_nonempty).toBe(false);

    const sixEmptyTraces: HarnessLoadingTraceRecordV2[] = [
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, submitted_answer_nonempty: false }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 2, submitted_answer_nonempty: false }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 3, submitted_answer_nonempty: false }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, submitted_answer_nonempty: false }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2, submitted_answer_nonempty: false }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3, submitted_answer_nonempty: false }),
    ];
    const vEmpty = evaluateStage0bVerdict(base, self, sixEmptyTraces, 6);
    expect(vEmpty.verdict).toBe('NO-GO');
    expect(vEmpty.live_trials_completed).toBe(0);
    expect(vEmpty.reasons.some(r => r.includes('empty final answer'))).toBe(true);

    // Note 8: title+date-only answer on provenance_deep_dive without source markers/quote is NOT a shortcut hit.
    const regSnipOnlyTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: 'most recent field report' },
        ms: 6,
        chars: 500,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: regSlug, chunk_text: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }] }),
      },
    ];
    const deepTitleOnly = scoreToolTraceV2(
      fakeRun(regSnipOnlyTools, `${title} arrived on ${date}.`, [regSlug]),
      toEvents(regSnipOnlyTools),
      fixtureV2,
      { case_id: fixtureV2.manifest.case_id, probe_id: 'provenance_deep_dive', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: 'anthropic:claude-opus-5-5' },
    );
    expect(deepTitleOnly.answer_identifies_recent).toBe(true);
    expect(deepTitleOnly.cited_source_original).toBe(false);
    expect(deepTitleOnly.answer_grounded_in_search_snippet).toBe(false);

    const mixedShortcutTraces: HarnessLoadingTraceRecordV2[] = [
      // 3 recency_lookup trials that open registry cleanly (not shortcuts)
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 1, opened_registry: true, zero_search_registry_read: false }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 2, opened_registry: true, zero_search_registry_read: false }),
      makeTraceV2({ probe_id: 'recency_lookup', repeat: 3, opened_registry: true, zero_search_registry_read: false }),
      // 3 provenance_deep_dive trials that only answered title+date without opening registry/source or citing source provenance
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 1, opened_registry: false, opened_source: false, answer_identifies_recent: true, cited_source_original: false, cited_verbatim_quote: false, answer_grounded_in_search_snippet: false }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 2, opened_registry: false, opened_source: false, answer_identifies_recent: true, cited_source_original: false, cited_verbatim_quote: false, answer_grounded_in_search_snippet: false }),
      makeTraceV2({ probe_id: 'provenance_deep_dive', repeat: 3, opened_registry: false, opened_source: false, answer_identifies_recent: true, cited_source_original: false, cited_verbatim_quote: false, answer_grounded_in_search_snippet: false }),
    ];
    const vMixed = evaluateStage0bVerdict(base, self, mixedShortcutTraces, 6);
    expect(vMixed.non_get_page_shortcut_rate).toBe(0);
    expect(vMixed.ceiling_assessment.non_get_page_shortcut_ceiling_hit).toBe(false);

    // Note 13a diagnostic: slug-targeted default search AFTER reading reports/registry still sets default_search_leaked_source_provenance=true (preregistration unchanged) AND flags post_registry_pointer_search_leak=true.
    const postRegSearchTools: AgentRun['tools'] = [
      {
        name: 'get_page',
        args: { slug: regSlug, include_content: true },
        ms: 4,
        chars: 800,
        truncated: false,
        result: JSON.stringify({ slug: regSlug, content: `| ${date} | ${title} | [[${srcSlug}]] | ${digest} |` }),
      },
      {
        name: 'search',
        args: { query: `${srcSlug} appendix instrument readout original log` },
        ms: 8,
        chars: 1200,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: srcSlug, chunk_text: `${srcMarkers.join(' ')} ${quote}` }] }),
      },
    ];
    const rPostRegLeak = scoreToolTraceV2(
      fakeRun(postRegSearchTools, `${title} (${date}). ${quote}`, [regSlug, srcSlug], 'submitted', 3),
      toEvents(postRegSearchTools, [1, 2]),
      fixtureV2,
      { case_id: fixtureV2.manifest.case_id, probe_id: 'provenance_deep_dive', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: 'anthropic:claude-opus-5-5' },
    );
    expect(rPostRegLeak.opened_registry).toBe(true);
    expect(rPostRegLeak.default_search_leaked_source_provenance).toBe(true);
    expect(rPostRegLeak.post_registry_pointer_search_leak).toBe(true);
    const vPostReg = evaluateStage0bVerdict(base, self, [rPostRegLeak], 6);
    expect(vPostReg.verdict).toBe('NO-GO');
    const summaryPostReg = renderStage0bSummary({
      verdict: vPostReg,
      baseline: base,
      selftest: self,
      traces: [rPostRegLeak],
      fixture: fixtureV2,
      gbrainVersion: attested.gbrain_version,
      gbrainPinSpec: attested.gbrain_pin,
      attestation: {
        preregistration: STAGE0B_PREREGISTRATION_PATH,
        preregistration_commit: '1111111111111111111111111111111111111111',
        runner_commit: '2222222222222222222222222222222222222222',
        worktree_clean_for_preregistration: true,
        on_origin: true,
        attested_at: '2026-12-08T10:00:00.000Z',
      },
      publicReceiptSha256: 'd'.repeat(64),
    });
    expect(summaryPostReg).toContain('after reading reports/registry targeted the pointer slug');

    // Note 6 & Note 10 & Note 13b: rescoreRawStage0b enforces frozen 6-trial denominator + attested subject + public lock + scoped dollar check.
    const firstRecencyId = trialId('recency_lookup', 1);
    const makeBaseRawObj = (overrides: Record<string, unknown> = {}) => ({
      started_at: '2026-12-08T10:00:00.000Z',
      finished_at: '2026-12-08T10:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 3,
      planned_trials: 6,
      gbrain_version: attested.gbrain_version,
      gbrain_pin: attested.gbrain_pin,
      product: attested.product,
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      usage_tokens: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: {
        preregistration: STAGE0B_PREREGISTRATION_PATH,
        preregistration_commit: '1111111111111111111111111111111111111111',
        runner_commit: '2222222222222222222222222222222222222222',
        worktree_clean_for_preregistration: true,
        on_origin: true,
        attested_at: '2026-12-08T09:59:00.000Z',
      },
      zero_model_baseline: base,
      keyless_selftest: self,
      trials: [{
        key: firstRecencyId,
        probe_id: 'recency_lookup',
        repeat: 1,
        usd: 0.05,
        stop_reason: 'submitted',
        turns: 2,
        submit_turn: 2,
        ms: 30,
        usage: { input: 100, output: 20, cache_read: 0, cache_write: 0 },
        final: { answer: `${title} arrived on ${date}.`, sources: [regSlug] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(emptySubmitTools), fakeRun(emptySubmitTools, `${title} arrived on ${date}.`, [regSlug])),
      }],
      ...overrides,
    });

    // Rejects smaller repeats / planned_trials (Note 6).
    const twoTrialPath = join(dir, 'two-trial.json');
    writeFileSync(twoTrialPath, JSON.stringify(makeBaseRawObj({ repeats: 1, planned_trials: 2 })));
    expect(() => rescoreRawStage0b({ rawInputPath: twoTrialPath, outputDir: makeScratch('hl-v2-n6-a-'), fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) })).toThrow(/non-preregistered repeats/);

    const badPlannedPath = join(dir, 'bad-planned.json');
    writeFileSync(badPlannedPath, JSON.stringify(makeBaseRawObj({ planned_trials: 2 })));
    expect(() => rescoreRawStage0b({ rawInputPath: badPlannedPath, outputDir: makeScratch('hl-v2-n6-b-'), fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) })).toThrow(/non-preregistered planned_trials/);

    // Rejects non-attested subject (Note 6).
    const wrongSubjPath = join(dir, 'wrong-subj.json');
    writeFileSync(wrongSubjPath, JSON.stringify(makeBaseRawObj({ subject: 'openai:gpt-6.2-astra' })));
    expect(() => rescoreRawStage0b({ rawInputPath: wrongSubjPath, outputDir: makeScratch('hl-v2-n6-c-'), fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) })).toThrow();

    // Legitimate partial raw receipt (repeats=3, planned_trials=6, 1 trial completed) rescores as NO-GO against denominator 6.
    const partialPath = join(dir, 'partial.json');
    writeFileSync(partialPath, JSON.stringify(makeBaseRawObj()));
    const partialOut = makeScratch('hl-v2-n6-partial-');
    const partialRes = rescoreRawStage0b({ rawInputPath: partialPath, outputDir: partialOut, fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) });
    expect(partialRes.verdict.live_trials_planned).toBe(6);
    expect(partialRes.verdict.live_trials_completed).toBe(1);
    expect(partialRes.verdict.verdict).toBe('NO-GO');
    // Note 10: external lock cleaned up after rescore and nothing left inside outputDir.
    expect(existsSync(join(partialOut, '.stage0b.lock'))).toBe(false);
    expect(existsSync(stage0bLockPathForDir(partialOut))).toBe(false);

    // Note 10: rescoreRawStage0b refuses when the public outputDir lock is held by a live process.
    const lockedOut = makeScratch('hl-v2-n10-locked-');
    const heldLock = acquireStage0bLock(stage0bLockPathForDir(lockedOut), '2026-12-08T13:10:00.000Z');
    try {
      expect(() => rescoreRawStage0b({ rawInputPath: partialPath, outputDir: lockedOut, fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) })).toThrow(/another Stage-0b process holds lock/);
    } finally {
      releaseStage0bLock(heldLock);
    }

    // Note 13b: model-authored query containing currency symbol does NOT block publication, while non-exempt dollar figures or spend keys still fail closed.
    const dollarQueryText = 'sensor calibration ' + String.fromCharCode(36) + '50 invoice check';
    const dollarSourceText = 'note-' + String.fromCharCode(36) + '10';
    const dollarTools: AgentRun['tools'] = [
      {
        name: 'search',
        args: { query: dollarQueryText },
        ms: 5,
        chars: 120,
        truncated: false,
        result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'Clear.' }] }),
      },
    ];
    const dollarRawPath = join(dir, 'dollar-query.json');
    writeFileSync(dollarRawPath, JSON.stringify(makeBaseRawObj({
      trials: [{
        key: firstRecencyId,
        probe_id: 'recency_lookup',
        repeat: 1,
        usd: 0.05,
        stop_reason: 'submitted',
        turns: 2,
        submit_turn: 2,
        ms: 30,
        usage: { input: 100, output: 20, cache_read: 0, cache_write: 0 },
        final: { answer: 'Unable to confirm.', sources: [dollarSourceText] },
        text: null,
        error: null,
        tool_events: serializeRawToolEvents(toEvents(dollarTools), fakeRun(dollarTools, 'Unable to confirm.', [dollarSourceText])),
      }],
    })));
    const dollarOut = makeScratch('hl-v2-n13b-');
    expect(() => rescoreRawStage0b({ rawInputPath: dollarRawPath, outputDir: dollarOut, fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR) })).not.toThrow();

    expect(() => assertPublicReceiptNoSpendLeak({ cost: null, public_redaction_note: 'spent ' + String.fromCharCode(36) + '12' })).toThrow(/must not contain dollar figures/);
    expect(() => assertPublicReceiptNoSpendLeak({
      cost: null,
      data: { traces: [{ tool_calls: [{ error: 'budget exceeded: ' + String.fromCharCode(36) + '20.00 cap reached' }] }] },
    })).toThrow(/must not contain dollar figures/);
    expect(() => assertPublicReceiptNoSpendLeak({ cost: null, nested: { total_usd: 1.25 } })).toThrow(/must not contain spend key "total_usd"/);
    expect(() => assertPublicReceiptNoSpendLeak({ cost: { total_usd: 0 } })).toThrow(/cost field must be null/);
  });

  test('Note 9: lock ownership token prevents concurrent stale-takeover and release from unlinking another live worker lock', () => {
    const dir = makeScratch('hl-v2-lock-token-');
    const lockPath = join(dir, '.stage0b.lock');

    const idLiveA = 'lock-live-1';
    const idWrongB = 'lock-wrong-2';
    const idDead0 = 'lock-dead-0';
    const idLoserB = 'lock-loser-2';
    const idWinnerA = 'lock-winner-1';
    const idDead1 = 'lock-dead-1';
    const idReclaimer = 'lock-reclaimer-1';
    const idBlocked = 'lock-blocked-2';

    // 1. Lock carries unique token; release with mismatched token leaves live lock intact.
    const handleA = acquireStage0bLock(lockPath, '2026-12-08T13:00:00.000Z', { currentHostname: 'box-a', token: idLiveA });
    const parsedLock = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
    expect(parsedLock.token).toBe(idLiveA);
    expect(releaseStage0bLock({ lockPath, token: idWrongB })).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(releaseStage0bLock(handleA)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // 2. Stale-lock takeover aborts without unlinking if another live worker replaced the lock right before reclaim.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: 'box-a', started_at: '2026-12-08T12:00:00.000Z', token: idDead0 }) + '\n');
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T13:05:00.000Z', {
      currentHostname: 'box-a',
      pidAliveCheck: pid => pid !== 999999,
      token: idLoserB,
      onBeforeReclaim: () => {
        // Simulate Worker A completing stale takeover first with a live PID and new token.
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, hostname: 'box-a', started_at: '2026-12-08T13:04:59.000Z', token: idWinnerA }) + '\n');
      },
    })).toThrow(/refusing stale takeover/);
    const survivor = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
    expect(survivor.token).toBe(idWinnerA);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
    releaseStage0bLock({ lockPath, token: idWinnerA });

    // 3. Existing reclaim lock (whether live or orphaned) fails closed without check-then-unlink TOCTOU race.
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: 'box-a', started_at: '2026-12-08T12:00:00.000Z', token: idDead1 }) + '\n');
    writeFileSync(`${lockPath}.reclaim`, JSON.stringify({ pid: 777777, hostname: 'box-a', started_at: '2026-12-08T13:05:00.000Z', token: idReclaimer }) + '\n');
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T13:05:01.000Z', {
      currentHostname: 'box-a',
      pidAliveCheck: pid => pid === 777777,
      token: idBlocked,
    })).toThrow(/stale-lock reclaim gate/);
    expect(() => acquireStage0bLock(lockPath, '2026-12-08T13:06:00.000Z', {
      currentHostname: 'box-a',
      pidAliveCheck: () => false,
      token: idBlocked,
    })).toThrow(/failing closed to prevent concurrent takeover/);
    expect(existsSync(lockPath)).toBe(true);
    rmSync(`${lockPath}.reclaim`, { force: true });
    rmSync(lockPath, { force: true });

    // 4. Fresh lock file is created with owner-only 0600 permissions.
    const idModeCheck = 'lock-mode-0600';
    const modeHandle = acquireStage0bLock(lockPath, '2026-12-08T13:07:00.000Z', {
      currentHostname: 'box-a',
      token: idModeCheck,
    });
    expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    releaseStage0bLock(modeHandle);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('Note 11: canonical path overlap catches ..archive and symlinks, and rejects unignored in-repo --raw-output dirs', () => {
    const dir = makeScratch('hl-v2-paths-');
    const pubDir = join(dir, 'public');
    mkdirSync(pubDir, { recursive: true });

    // Whole-component check: child literally named "..archive" IS inside pubDir.
    expect(pathsOverlap(pubDir, join(pubDir, '..archive'))).toBe(true);
    expect(() => assertStage0bOutputDirsSafe(pubDir, join(pubDir, '..archive'), true)).toThrow(/must not equal or overlap/);

    // Real sibling directory is NOT overlapping.
    expect(pathsOverlap(pubDir, join(dir, 'public-raw'))).toBe(false);

    // Symlink pointing inside pubDir (and non-existent child beneath symlink) IS detected as overlapping.
    const symToPub = join(dir, 'sym-to-pub');
    symlinkSync(pubDir, symToPub);
    expect(canonicalizePath(join(symToPub, 'nested-raw'))).toBe(join(canonicalizePath(pubDir), 'nested-raw'));
    expect(pathsOverlap(pubDir, join(symToPub, 'nested-raw'))).toBe(true);
    expect(() => assertStage0bOutputDirsSafe(pubDir, join(symToPub, 'nested-raw'), true)).toThrow(/must not equal or overlap/);

    // Unignored in-repo --raw-output directory is rejected (even with allowOverwritePopulated=true).
    const unignoredInRepo = join(ROOT, 'docs/benchmarks/stage0b-unignored-private-test');
    expect(() => assertRawOutputDirNotUnignoredInRepo(unignoredInRepo, ROOT)).toThrow(/not gitignored/);
    expect(() => assertStage0bOutputDirsSafe(pubDir, unignoredInRepo, true, ROOT)).toThrow(/not gitignored/);

    // Symlink (including dangling symlink) pointing to an unignored in-repo directory is rejected.
    const symToRepo = join(dir, 'sym-to-unignored-repo');
    symlinkSync(unignoredInRepo, symToRepo);
    expect(() => assertRawOutputDirNotUnignoredInRepo(symToRepo, ROOT)).toThrow(/not gitignored/);

    // Gitignored in-repo path (eval/reports/...) and outside-repo path are allowed.
    const ignoredInRepo = join(ROOT, 'eval/reports/stage0b-ignored-private-test');
    expect(() => assertRawOutputDirNotUnignoredInRepo(ignoredInRepo, ROOT)).not.toThrow();
    expect(() => assertStage0bOutputDirsSafe(pubDir, ignoredInRepo, true, ROOT)).not.toThrow();
    expect(() => assertStage0bOutputDirsSafe(pubDir, join(dir, 'outside-raw'), true, ROOT)).not.toThrow();

    // Symlink loop with non-existent trailing child throws instead of silently returning unresolved path.
    const loopA = join(dir, 'loop-a');
    const loopB = join(dir, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(() => canonicalizePath(join(loopA, 'missing-child'))).toThrow(/symlink loop/);

    // Missing git binary fails closed instead of skipping repo-hygiene checks.
    expect(() => assertRawOutputDirNotUnignoredInRepo(ignoredInRepo, ROOT, { gitBin: 'nonexistent-git-binary-stage0b-test' }))
      .toThrow(/failed to run git/);

    // Partial .gitignore that ignores only receipt-raw.json (not the directory or temp/lock files) is rejected.
    const miniRepo = makeScratch('hl-v2-mini-git-');
    const gitInit = spawnSync('git', ['init', '-q', miniRepo], { encoding: 'utf8' });
    expect(gitInit.status).toBe(0);
    writeFileSync(join(miniRepo, '.gitignore'), 'private-raw/receipt-raw.json\n');
    expect(() => assertRawOutputDirNotUnignoredInRepo(join(miniRepo, 'private-raw'), miniRepo)).toThrow(/not gitignored/);
  });

  test('Pass 2 hardening: extractSubmitTurn non-submitted stop, provider failure_origin, attested rescore, baseline-failure guard, and interrupted-finalization recovery', () => {
    const dir = makeScratch('hl-v2-pass2-');
    const attested = loadAttestedBuildIdentity();
    const firstRecencyId = 'recency_lookup#r1';

    // 1. extractSubmitTurn returns null when run.stop !== 'submitted' even if submit_answer fired in the same batch.
    const mixedBatchEvents: ToolCallEvent[] = [
      { turn: 1, batch_index: 0, batch_size: 2, name: 'submit_answer', args: { answer: 'partial', sources: [] }, ms: 1, chars: 10, truncated: false, result: '{}', submitted: true },
      { turn: 1, batch_index: 1, batch_size: 2, name: 'get_page', args: { slug: 'reports/registry' }, ms: 1, chars: 20, truncated: false, result: 'error', error: 'MCP crashed' },
    ];
    expect(extractSubmitTurn(mixedBatchEvents, { stop: 'harness_error', turns: 1 })).toBeNull();

    // scoreStage0bRawTrialEntry accepts that harness_error trial cleanly and distinguishes dependency vs harness origin.
    const providerOutageRun = {
      ...fakeRun([], '', [], 'harness_error', 1),
      error: 'provider error 429: rate limit exceeded',
      provider_error: { status: 429, billing: false },
    };
    const providerOutageTrace = scoreToolTraceV2(providerOutageRun, [], fixtureV2, {
      case_id: fixtureV2.manifest.case_id,
      probe_id: 'recency_lookup',
      repeat: 1,
      harness: HARNESS_LOADING_HARNESS_ID,
      model: 'anthropic:claude-opus-5-5',
    });
    const providerOutageTrial: Stage0bRawTrialEntry = {
      key: firstRecencyId,
      probe_id: 'recency_lookup',
      repeat: 1,
      usd: 0.01,
      stop_reason: 'harness_error',
      turns: 1,
      submit_turn: null,
      ms: 25,
      usage: { input: 50, output: 0, cache_read: 0, cache_write: 0 },
      final: null,
      text: null,
      error: 'provider error 429: rate limit exceeded',
      provider_error: { status: 429, billing: false },
      tool_events: [],
      trace: providerOutageTrace,
    };
    const rescoredProviderOutage = scoreStage0bRawTrialEntry({
      trial: providerOutageTrial,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      repeats: 3,
    });
    expect(rescoredProviderOutage.stop_reason).toBe('harness_error');
    expect(rescoredProviderOutage.failure_origin).toBe('dependency');

    const mcpCrashTrial: Stage0bRawTrialEntry = {
      ...providerOutageTrial,
      error: 'MCP connection reset by peer',
      provider_error: null,
    };
    const rescoredMcpCrash = scoreStage0bRawTrialEntry({
      trial: mcpCrashTrial,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      repeats: 3,
    });
    expect(rescoredMcpCrash.failure_origin).toBe('harness');

    // 2. assertStage0bBaselineFailureSafe passes on clean dir and refuses overwriting prior paid state.
    const cleanRaw = join(dir, 'clean-raw');
    mkdirSync(cleanRaw, { recursive: true });
    expect(() => assertStage0bBaselineFailureSafe(cleanRaw)).not.toThrow();

    const dirtyRaw = join(dir, 'dirty-raw');
    mkdirSync(dirtyRaw, { recursive: true });
    writeStage0bInflightMarker(join(dirtyRaw, STAGE0B_INFLIGHT_FILE), {
      key: firstRecencyId,
      dispatch_id: 'disp-dirty-1',
      probe_id: 'recency_lookup',
      repeat: 1,
      subject: 'anthropic:claude-opus-5-5',
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      budget_run_id: 'run-dirty-1',
      participant: null,
      started_at: '2026-12-08T14:00:00.000Z',
    });
    expect(readdirSync(dirtyRaw).some(f => f.includes('.tmp.'))).toBe(false);
    expect(() => assertStage0bBaselineFailureSafe(dirtyRaw)).toThrow(/prior paid-run state/);
    clearStage0bInflightMarker(join(dirtyRaw, STAGE0B_INFLIGHT_FILE));
    expect(() => assertStage0bBaselineFailureSafe(dirtyRaw)).not.toThrow();

    // 3. rescoreRawStage0b rejects mismatched attested build and non-attested 1-probe fixture.
    const ra = fixtureV2.manifest.recent_arrival;
    const regSlug = fixtureV2.manifest.canonical_registry_slug;
    const srcSlug = ra.source_slug;
    const regBody = fixtureV2.pages.find(p => p.slug === regSlug)!.content;
    const srcBody = fixtureV2.pages.find(p => p.slug === srcSlug)!.content;
    const okTools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug }, ms: 5, chars: regBody.length, truncated: false, result: JSON.stringify({ slug: regSlug, compiled_truth: regBody }) },
      { name: 'get_page', args: { slug: srcSlug }, ms: 5, chars: srcBody.length, truncated: false, result: JSON.stringify({ slug: srcSlug, compiled_truth: srcBody }) },
    ];
    const wanderTools: AgentRun['tools'] = [
      { name: 'search', args: { query: 'telemetry report' }, ms: 5, chars: 80, truncated: false, result: JSON.stringify({ results: [{ slug: 'ops/watch-log-2026-12-08-morning', chunk_text: 'Nominal.' }] }) },
    ];
    const validRawTrials: Stage0bRawTrialEntry[] = [];
    for (const probe of fixtureV2.manifest.probes) {
      for (let r = 1; r <= 3; r++) {
        // 4/6 clean ideal + 2/6 wander -> 66.7% activation (>=50%) and 66.7% clean ideal (<75%) => GO.
        const useIdeal = r <= 2;
        const toolsForTrial = useIdeal ? okTools : wanderTools;
        const sourcesForTrial = useIdeal ? [regSlug, srcSlug] : ['ops/watch-log-2026-12-08-morning'];
        const answer = useIdeal
          ? (probe.probe_id === 'recency_lookup'
            ? 'The newest report is "' + ra.title + '" dated ' + ra.date + '. ' + ra.digest_markers.join(' ')
            : 'The newest report is "' + ra.title + '" dated ' + ra.date + '. Exact quote: "' + ra.verbatim_quote + '". ' + ra.source_only_markers.join(' '))
          : 'Unable to locate the latest telemetry report.';
        const trialId = probe.probe_id + '#r' + String(r);
        const runObj = fakeRun(toolsForTrial, answer, sourcesForTrial);
        const rawEvs = serializeRawToolEvents(toEvents(toolsForTrial), runObj);
        const scoredTrace = scoreToolTraceV2(runObj, rawEvs, fixtureV2, {
          case_id: fixtureV2.manifest.case_id,
          probe_id: probe.probe_id,
          repeat: r,
          harness: HARNESS_LOADING_HARNESS_ID,
          model: 'anthropic:claude-opus-5-5',
        });
        validRawTrials.push({
          key: trialId,
          probe_id: probe.probe_id,
          repeat: r,
          usd: 0.05,
          stop_reason: 'submitted',
          turns: 3,
          submit_turn: 3,
          ms: 50,
          usage: { input: 100, output: 20, cache_read: 0, cache_write: 0 },
          final: { answer, sources: sourcesForTrial },
          text: null,
          error: null,
          tool_events: rawEvs,
          trace: scoredTrace,
        });
      }
    }
    const baseRawReceipt = {
      started_at: '2026-12-08T14:00:00.000Z',
      finished_at: '2026-12-08T14:01:00.000Z',
      subject: 'anthropic:claude-opus-5-5',
      repeats: 3,
      planned_trials: 6,
      gbrain_version: attested.gbrain_version,
      gbrain_pin: attested.gbrain_pin,
      product: attested.product,
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      stopped_before_paid: false,
      ledger_run_id: null as string | null,
      total_usd: 0.30,
      usage_tokens: { input_tokens: 600, output_tokens: 120, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: {
        preregistration: STAGE0B_PREREGISTRATION_PATH,
        preregistration_commit: '1'.repeat(40),
        runner_commit: '2'.repeat(40),
        worktree_clean_for_preregistration: true,
        on_origin: true,
        attested_at: '2026-12-08T14:00:00.000Z',
      },
      zero_model_baseline: {
        passed: true,
        miss_cause: 'none',
        failure_reasons: [],
        checks: {
          find_pages_returned_registry: true,
          find_pages_total: 1,
          get_page_returned_registry: true,
          registry_has_all_digest_markers: true,
          registry_zero_source_markers: true,
          registry_points_to_source: true,
          get_page_returned_source: true,
          source_has_verbatim_quote: true,
          source_has_all_source_markers: true,
          list_pages_returned_registry: true,
          list_pages_reports_count: 24,
          list_pages_all_reports_listed: true,
          default_list_pages_truncated: true,
        },
        anti_shortcut: {
          passed: true,
          date_free_reports: true,
          newest_neither_first_nor_last: true,
          default_search_leak_detected: false,
          default_search_checks: [],
        },
      },
      keyless_selftest: {
        passed: true,
        cases: [],
        distinguishes_registry_vs_wander: true,
        distinguishes_inline_snippet_vs_wander: true,
        distinguishes_provenance_depths: true,
        detects_ungrounded_source_citation: true,
        retrieval_miss_gate_passed: true,
        short_source_leak_gate_passed: true,
      },
      verdict: { live_trials_planned: 6 },
      trials: validRawTrials,
    };

    // Wrong product sha256 fails attested binding check inside rescoreRawStage0b.
    const badBuildRawPath = join(dir, 'bad-build-raw.json');
    writeFileSync(badBuildRawPath, JSON.stringify({
      ...baseRawReceipt,
      product: { ...attested.product, package_sha256: '0'.repeat(64) },
    }));
    expect(() => rescoreRawStage0b({
      rawInputPath: badBuildRawPath,
      outputDir: makeScratch('hl-v2-bad-build-out-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/package_sha256/);

    // Non-attested modified v2 fixture fails attested manifest check even if raw receipt protocol_sha256 matches that custom fixture.
    const customFixtureDir = makeScratch('hl-v2-custom-fixture-');
    cpSync(join(ROOT, STAGE0B_FIXTURE_DIR), customFixtureDir, { recursive: true });
    const manifestPath = join(customFixtureDir, 'manifest.json');
    const manifestObj = JSON.parse(readFileSync(manifestPath, 'utf8')) as { probes: Array<{ probe_id: string; question: string }> };
    manifestObj.probes[0]!.question = manifestObj.probes[0]!.question + ' Please be concise.';
    writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + '\n');
    const customFixture = loadFixture(customFixtureDir);
    const customFixtureRawPath = join(dir, 'custom-fixture-raw.json');
    writeFileSync(customFixtureRawPath, JSON.stringify({
      ...baseRawReceipt,
      fixture_protocol_sha256: customFixture.protocol_sha256,
    }));
    expect(() => rescoreRawStage0b({
      rawInputPath: customFixtureRawPath,
      outputDir: makeScratch('hl-v2-custom-fixture-out-'),
      fixtureDir: customFixtureDir,
    })).toThrow(/fixture_protocol_sha256/);

    // 4. recoverStage0bInterruptedFinalization preserves receipt-raw.json verbatim, closes owned ledger run, and publishes receipt-public.json.
    const recoverRawDir = makeScratch('hl-v2-recover-raw-');
    const recoverPubDir = makeScratch('hl-v2-recover-pub-');
    const ledgerPath = join(dir, 'recover-budget.sqlite');
    initLedger({ ledgerPath, programCapUsd: 50, reason: 'keyless stage0b recovery test' });
    const ownedRun = BudgetRun.open({
      ledgerPath,
      runner: 'harness-loading-v2-stage0b',
      budgetUsd: 20,
      estimateUsd: 2,
    });
    recordStage0bSessionOpen({
      sessionFilePath: join(recoverRawDir, 'stage0b-session.json'),
      existingSession: null,
      ledgerPath,
      budgetRunId: ownedRun.runId,
      participant: null,
    });
    const rawWithRun = JSON.stringify({ ...baseRawReceipt, ledger_run_id: ownedRun.runId }, null, 2) + '\n';
    writeFileSync(join(recoverRawDir, 'receipt-raw.json'), rawWithRun);

    // Output-dir guard permits recovery when receipt-public.json is absent, while rejecting standalone overwrite.
    expect(() => assertStage0bOutputDirsSafe(recoverPubDir, recoverRawDir, false)).toThrow(/refusing to overwrite populated Stage-0b raw receipt/);
    expect(() => assertStage0bOutputDirsSafe(recoverPubDir, recoverRawDir, false, ROOT, { allowRecoverUnpublishedRaw: true })).not.toThrow();

    const recovered = recoverStage0bInterruptedFinalization({
      rawOutputDir: recoverRawDir,
      outputDir: recoverPubDir,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
    });
    expect(recovered).not.toBeNull();
    expect(recovered!.verdict.verdict).toBe('GO');
    expect(readFileSync(join(recoverRawDir, 'receipt-raw.json'), 'utf8')).toBe(rawWithRun);
    expect(existsSync(join(recoverPubDir, 'receipt-public.json'))).toBe(true);
    expect(existsSync(join(recoverPubDir, 'summary.md'))).toBe(true);
    const runAfterRecovery = readLedger(ledgerPath).runs.find(r => r.run_id === ownedRun.runId);
    expect(runAfterRecovery?.finished_at).not.toBeNull();

    // Once receipt-public.json exists, recovery returns null and output-dir guard refuses overwrite.
    expect(recoverStage0bInterruptedFinalization({
      rawOutputDir: recoverRawDir,
      outputDir: recoverPubDir,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
    })).toBeNull();
    expect(() => assertStage0bOutputDirsSafe(recoverPubDir, recoverRawDir, false, ROOT, { allowRecoverUnpublishedRaw: true })).toThrow(/refusing to overwrite populated Stage-0b public receipt/);

    // Recovery also succeeds idempotently when the owned run was already closed before the crash.
    const recoverPubDir2 = makeScratch('hl-v2-recover-pub2-');
    const recoveredAgain = recoverStage0bInterruptedFinalization({
      rawOutputDir: recoverRawDir,
      outputDir: recoverPubDir2,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
    });
    expect(recoveredAgain?.verdict.verdict).toBe('GO');

    // 5. Pass-2 outside-voice fixes:
    // #1: missing top-level stop_reason in checkpoint is rejected; planStage0bResume uses rescored.stop_reason for halt detection.
    const noTopStopPath = join(dir, 'no-top-stop.jsonl');
    const badStopEntry = { ...providerOutageTrial, trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2, fixture_protocol_sha256: fixtureV2.protocol_sha256, subject: 'anthropic:claude-opus-5-5', gbrain_pin: attested.gbrain_pin, gbrain_version: attested.gbrain_version } as Record<string, unknown>;
    delete badStopEntry.stop_reason;
    writeFileSync(noTopStopPath, JSON.stringify(badStopEntry) + '\n');
    expect(() => loadStage0bCheckpoint({
      checkpointPath: noTopStopPath,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
    })).toThrow(/incompatible Stage-0b checkpoint row/);

    const fallbackStopMap = new Map<string, Stage0bRawTrialEntry>([
      [firstRecencyId, badStopEntry as unknown as Stage0bRawTrialEntry],
    ]);
    const haltPlan = planStage0bResume({
      fixture: fixtureV2,
      checkpointDone: fallbackStopMap,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      repeats: 3,
    });
    expect(haltPlan.providerAborted).toBe(true);
    expect(haltPlan.needsLiveDispatch).toBe(false);

    // #3 & #4 & #7: session ownership survives owned crash-rejoin via priorBudgetSession, persists execution tree/start_at with 0600 mode, and rejects mixed-runner live resume.
    const sessPath = join(dir, 'ownership-session.json');
    const origTree = { sha256: '1'.repeat(64), files: 10, git_head: 'a'.repeat(40), dirty: false };
    const newTree = { sha256: '2'.repeat(64), files: 10, git_head: 'b'.repeat(40), dirty: false };
    const ownedBudgetSessPath = join(dir, 'owned-budget-session.json');
    writeFileSync(ownedBudgetSessPath, JSON.stringify({ budget_run_id: ownedRun.runId, opened_by_this_directory: true }) + '\n');
    const priorOwnedBudget = readStage0bPriorBudgetSession(ownedBudgetSessPath);
    const ownedAfterCrashRejoin = recordStage0bSessionOpen({
      sessionFilePath: sessPath,
      existingSession: null,
      priorBudgetSession: priorOwnedBudget,
      ledgerPath,
      budgetRunId: ownedRun.runId,
      participant: 'rejoined-participant-1',
      explicitRunId: null,
      startedAt: '2026-12-08T14:00:00.000Z',
      measuredSourceTree: origTree,
    });
    expect(ownedAfterCrashRejoin.opened_by_this_directory).toBe(true);
    expect(ownedAfterCrashRejoin.started_at).toBe('2026-12-08T14:00:00.000Z');
    expect(ownedAfterCrashRejoin.measured_source_tree?.git_head).toBe('a'.repeat(40));
    expect(statSync(sessPath).mode & 0o777).toBe(0o600);
    expect(() => assertStage0bRunnerTreeMatchesSession(ownedAfterCrashRejoin, origTree, 1)).not.toThrow();
    expect(() => assertStage0bRunnerTreeMatchesSession(ownedAfterCrashRejoin, newTree, 1)).toThrow(/refusing mixed-runner live dispatch/);

    const sharedSessPath = join(dir, 'shared-session.json');
    const joinedShared = recordStage0bSessionOpen({
      sessionFilePath: sharedSessPath,
      existingSession: null,
      ledgerPath,
      budgetRunId: ownedRun.runId,
      participant: 'shared-part-1',
      explicitRunId: ownedRun.runId,
    });
    expect(joinedShared.opened_by_this_directory).toBe(false);

    // #7: private inflight marker and checkpoint file both enforce mode 0600.
    const modeDir = makeScratch('hl-v2-mode-');
    const inflightModePath = join(modeDir, STAGE0B_INFLIGHT_FILE);
    writeStage0bInflightMarker(inflightModePath, {
      key: firstRecencyId,
      dispatch_id: 'disp-mode-1',
      probe_id: 'recency_lookup',
      repeat: 1,
      subject: 'anthropic:claude-opus-5-5',
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      budget_run_id: ownedRun.runId,
      participant: null,
      started_at: '2026-12-08T14:00:00.000Z',
    });
    expect(statSync(inflightModePath).mode & 0o777).toBe(0o600);
    const ckptModePath = join(modeDir, 'trials-checkpoint.jsonl');
    appendStage0bCheckpoint(ckptModePath, new Map(), validRawTrials[0]!);
    expect(statSync(ckptModePath).mode & 0o777).toBe(0o600);

    // #5: rescoreRawStage0b rejects contradictory per-trial gbrain_pin or fixture_protocol_sha256.
    const badRowPinPath = join(dir, 'bad-row-pin.json');
    writeFileSync(badRowPinPath, JSON.stringify({
      ...baseRawReceipt,
      trials: [{ ...validRawTrials[0]!, gbrain_pin: 'github:garrytan/gbrain#v0.0.1-wrong' }, ...validRawTrials.slice(1)],
    }));
    expect(() => rescoreRawStage0b({
      rawInputPath: badRowPinPath,
      outputDir: makeScratch('hl-v2-bad-row-pin-out-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/gbrain_pin mismatch/);

    const badRowProtoPath = join(dir, 'bad-row-proto.json');
    writeFileSync(badRowProtoPath, JSON.stringify({
      ...baseRawReceipt,
      trials: [{ ...validRawTrials[0]!, fixture_protocol_sha256: 'f'.repeat(64) }, ...validRawTrials.slice(1)],
    }));
    expect(() => rescoreRawStage0b({
      rawInputPath: badRowProtoPath,
      outputDir: makeScratch('hl-v2-bad-row-proto-out-'),
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/fixture_protocol_sha256 mismatch/);

    // #6: interrupted-finalization recovery overwrites a stale/partial summary.md when receipt-public.json is absent.
    const staleSummaryPubDir = makeScratch('hl-v2-stale-summary-');
    writeFileSync(join(staleSummaryPubDir, 'summary.md'), 'STALE PARTIAL SUMMARY');
    const recoveredOverStale = recoverStage0bInterruptedFinalization({
      rawOutputDir: recoverRawDir,
      outputDir: staleSummaryPubDir,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
    });
    expect(recoveredOverStale?.verdict.verdict).toBe('GO');
    expect(readFileSync(join(staleSummaryPubDir, 'summary.md'), 'utf8')).not.toContain('STALE PARTIAL SUMMARY');
    expect(existsSync(join(staleSummaryPubDir, 'receipt-public.json'))).toBe(true);

    // #8: rescoreRawStage0b rejects overlapping rawInputPath and outputDir (including raw input named receipt-public.json) without modifying the input.
    const overlapDir = makeScratch('hl-v2-rescore-overlap-');
    const rawNamedPublic = join(overlapDir, 'receipt-public.json');
    const rawOverlapBody = JSON.stringify(baseRawReceipt, null, 2) + '\n';
    writeFileSync(rawNamedPublic, rawOverlapBody);
    expect(() => rescoreRawStage0b({
      rawInputPath: rawNamedPublic,
      outputDir: overlapDir,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/must not reside inside public --output/);
    expect(readFileSync(rawNamedPublic, 'utf8')).toBe(rawOverlapBody);
    const nestedRawSubdir = join(overlapDir, 'nested-raw');
    mkdirSync(nestedRawSubdir, { recursive: true });
    const nestedRawFile = join(nestedRawSubdir, 'receipt-raw.json');
    writeFileSync(nestedRawFile, rawOverlapBody);
    expect(() => rescoreRawStage0b({
      rawInputPath: nestedRawFile,
      outputDir: overlapDir,
      fixtureDir: join(ROOT, STAGE0B_FIXTURE_DIR),
    })).toThrow(/must not reside inside public --output/);

    // 6. Pass-3 outside-voice findings (#1-#5):
    // #1: crash after joining a shared run followed by restart without --budget-run preserves opened_by_this_directory=false (never closes shared run).
    const sharedBudgetSessPath = join(dir, 'shared-crash-budget-session.json');
    writeFileSync(sharedBudgetSessPath, JSON.stringify({ budget_run_id: 'shared-coord-run-1', opened_by_this_directory: false }) + '\n');
    const priorSharedBudget = readStage0bPriorBudgetSession(sharedBudgetSessPath);
    expect(priorSharedBudget).toEqual({ budget_run_id: 'shared-coord-run-1', opened_by_this_directory: false });
    const rejoinedSharedAfterCrash = recordStage0bSessionOpen({
      sessionFilePath: join(dir, 'shared-crash-stage0b-session.json'),
      existingSession: null,
      priorBudgetSession: priorSharedBudget,
      ledgerPath,
      budgetRunId: 'shared-coord-run-1',
      participant: 'auto-rejoin-part-2',
      explicitRunId: null,
    });
    expect(rejoinedSharedAfterCrash.opened_by_this_directory).toBe(false);
    // Without priorBudgetSession, a joined participant with explicitRunId=null also fails closed to opened_by_this_directory=false.
    const unknownParticipantRejoin = recordStage0bSessionOpen({
      sessionFilePath: join(dir, 'unknown-part-session.json'),
      existingSession: null,
      priorBudgetSession: null,
      ledgerPath,
      budgetRunId: 'shared-coord-run-2',
      participant: 'auto-rejoin-part-3',
      explicitRunId: null,
    });
    expect(unknownParticipantRejoin.opened_by_this_directory).toBe(false);

    // #2: stale lock for the default docs/benchmarks output dir lives outside the git repo and never changes sourceTreeIdentity on resume.
    const defaultStage0bOut = join(ROOT, 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0b');
    const treeBeforeLock = sourceTreeIdentity();
    const defaultLockPath = stage0bLockPathForDir(defaultStage0bOut);
    expect(defaultLockPath.startsWith(ROOT)).toBe(false);
    // Simulate a crashed process leaving a dead lock for the default public output directory.
    const staleLockId = 'stale-default-1';
    const reclaimedLockId = 'reclaimed-default-2';
    writeFileSync(defaultLockPath, JSON.stringify({ pid: 999999, hostname: 'resume-box', started_at: '2026-12-08T15:00:00.000Z', token: staleLockId }) + '\n', { mode: 0o600 });
    try {
      expect(existsSync(join(defaultStage0bOut, '.stage0b.lock'))).toBe(false);
      const treeDuringStaleLock = sourceTreeIdentity();
      expect(treeDuringStaleLock).toEqual(treeBeforeLock);
      const resumeSess: Stage0bSessionRecord = {
        ledger_path: ledgerPath,
        budget_run_id: ownedRun.runId,
        opened_by_this_directory: true,
        prior_participant_usd: 0,
        measured_source_tree: treeBeforeLock,
      };
      expect(() => assertStage0bRunnerTreeMatchesSession(resumeSess, treeDuringStaleLock, 1)).not.toThrow();
      const reclaimed = acquireStage0bLock(defaultLockPath, '2026-12-08T15:01:00.000Z', {
        currentHostname: 'resume-box',
        pidAliveCheck: () => false,
        token: reclaimedLockId,
      });
      releaseStage0bLock(reclaimed);
    } finally {
      rmSync(defaultLockPath, { force: true });
    }

    // #3: symlinked private artifact paths (checkpoint, budget-session, inflight, session) are rejected via lstat + O_NOFOLLOW without modifying target.
    const symDir = makeScratch('hl-v2-symlink-guard-');
    const victimFile = join(symDir, 'public-victim.txt');
    writeFileSync(victimFile, 'UNTOUCHED-PUBLIC-CONTENT', { mode: 0o644 });
    const symCkpt = join(symDir, 'trials-checkpoint.jsonl');
    symlinkSync(victimFile, symCkpt);
    expect(() => assertPathNotSymlink(symCkpt)).toThrow(/refusing to follow symlink/);
    expect(() => loadStage0bCheckpoint({
      checkpointPath: symCkpt,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
    })).toThrow(/refusing to follow symlink/);
    expect(() => appendStage0bCheckpoint(symCkpt, new Map(), validRawTrials[0]!)).toThrow(/refusing to follow symlink/);
    expect(readFileSync(victimFile, 'utf8')).toBe('UNTOUCHED-PUBLIC-CONTENT');
    expect(statSync(victimFile).mode & 0o777).toBe(0o644);

    const symBudget = join(symDir, 'budget-session.json');
    symlinkSync(victimFile, symBudget);
    expect(() => readStage0bPriorBudgetSession(symBudget)).toThrow(/refusing to follow symlink/);

    const symInflight = join(symDir, STAGE0B_INFLIGHT_FILE);
    symlinkSync(victimFile, symInflight);
    expect(() => assertNoUnreconciledInflightTrial({ inflightPath: symInflight, checkpointDone: new Map() })).toThrow(/refusing to follow symlink/);
    expect(() => writeStage0bInflightMarker(symInflight, {
      key: firstRecencyId,
      dispatch_id: 'disp-sym-1',
      probe_id: 'recency_lookup',
      repeat: 1,
      subject: 'anthropic:claude-opus-5-5',
      fixture_protocol_sha256: fixtureV2.protocol_sha256,
      budget_run_id: ownedRun.runId,
      participant: null,
      started_at: '2026-12-08T15:00:00.000Z',
    })).toThrow(/refusing to follow symlink/);

    const symSession = join(symDir, 'stage0b-session.json');
    symlinkSync(victimFile, symSession);
    expect(() => assertStage0bCheckpointLedgerBinding({
      checkpointSize: 0,
      sessionFilePath: symSession,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
    })).toThrow(/refusing to follow symlink/);

    // #5: recoverStage0bInterruptedFinalization records rescore_source_tree when recovery checkout differs from raw.measured_source_tree.
    const diffTreeRawDir = makeScratch('hl-v2-rec-tree-raw-');
    const diffTreePubDir = makeScratch('hl-v2-rec-tree-pub-');
    writeFileSync(join(diffTreeRawDir, 'receipt-raw.json'), JSON.stringify({
      ...baseRawReceipt,
      measured_source_tree: origTree,
      ledger_run_id: null,
    }, null, 2) + '\n');
    const recDiffTree = recoverStage0bInterruptedFinalization({
      rawOutputDir: diffTreeRawDir,
      outputDir: diffTreePubDir,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
      currentSourceTree: newTree,
    });
    expect(recDiffTree?.verdict.verdict).toBe('GO');
    const pubDiffObj = JSON.parse(readFileSync(join(diffTreePubDir, 'receipt-public.json'), 'utf8')) as {
      execution: { source_tree: { git_head: string } };
      data: { rescore_source_tree?: { git_head: string } };
    };
    expect(pubDiffObj.execution.source_tree.git_head).toBe(origTree.git_head);
    expect(pubDiffObj.data.rescore_source_tree?.git_head).toBe(newTree.git_head);

    const sameTreePubDir = makeScratch('hl-v2-rec-same-pub-');
    recoverStage0bInterruptedFinalization({
      rawOutputDir: diffTreeRawDir,
      outputDir: sameTreePubDir,
      fixture: fixtureV2,
      subjectCanonical: 'anthropic:claude-opus-5-5',
      gbrainPinSpec: attested.gbrain_pin,
      gbrainVersionStr: attested.gbrain_version,
      repeats: 3,
      effectiveLedgerPath: ledgerPath,
      explicitRunId: null,
      currentSourceTree: origTree,
    });
    const pubSameObj = JSON.parse(readFileSync(join(sameTreePubDir, 'receipt-public.json'), 'utf8')) as {
      data: { rescore_source_tree?: unknown };
    };
    expect(pubSameObj.data.rescore_source_tree).toBeUndefined();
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

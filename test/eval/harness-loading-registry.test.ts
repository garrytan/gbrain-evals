/**
 * Keyless tests for the canonical-registry harness-loading Stage-0 slice (GST-5809):
 *   1. Synthetic fixture integrity and public-repo safety checks
 *   2. Zero-model deterministic baseline (find_pages + direct get_page + list_pages)
 *      against real gbrain serve over stdio (existing AgentBrain driver)
 *   3. Fail-closed retrieval-miss gate (missing registry stops as retrieval_not_harness)
 *   4. Deterministic tool-trace scorer (direct_one_hop, catalog_then_registry,
 *      search_then_registry, semantic_search_wander, missed_no_search; and
 *      provenance_depth none / shallow / medium / deep)
 *   5. Stage-0 subject guard, verdict logic, foreign-receipt refusal, and
 *      one-page preregistration + registry JSON checks
 *
 * Zero network calls: globalThis.fetch throws and counts throughout.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AgentRun, ToolCallEvent } from '../../eval/runner/cat40/loop.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import {
  assertAllowedStage0Subject,
  assertStage0OutputDirsSafe,
  DEFAULT_FIXTURE_DIR,
  evaluateStage0Verdict,
  HARNESS_LOADING_DEFAULT_SUBJECT,
  HARNESS_LOADING_HARNESS_ID,
  HARNESS_LOADING_PREREGISTRATION_PATH,
  HARNESS_LOADING_TOOLS,
  loadFixture,
  renderStage0Summary,
  rescoreRawStage0,
  runKeylessMode,
  runStage0SmokeMode,
  runKeylessSelfTest,
  runZeroModelBaseline,
  scoreToolTrace,
  type LoadedFixture,
} from '../../eval/runner/harness-loading-registry.ts';
import { AgentBrain } from '../../eval/runner/p5-agent.ts';
import { checkEntry, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { MACHINE_LOCAL_PATH, validateStoredReceipt } from '../../eval/runner/receipt.ts';
import { warnOnDashes, warnOnRuleCodes } from '../support/wording.ts';

const ROOT = resolve(import.meta.dir, '../..');
const REGISTRY_JSON_PATH = join(ROOT, 'docs/benchmarks/preregistrations.d/harness-loading-registry-stage0.json');
const PREREG_ABS_PATH = join(ROOT, HARNESS_LOADING_PREREGISTRATION_PATH);
const CHANGELOG_ABS_PATH = join(ROOT, 'changelog.d/harness-loading-registry-stage0.md');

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
): AgentRun {
  return {
    model: 'scripted',
    final: stop === 'submitted' ? { answer: finalAnswer, sources } : null,
    stop,
    turns: tools.length + 1,
    tools,
    usage: { input: 100, output: 40, cache_read: 0, cache_write: 0, requests: tools.length + 1 },
    usd: 0,
    ms: 15,
    model_ms: 10,
    tool_ms: 5,
  };
}

function toToolEvents(tools: AgentRun['tools']): ToolCallEvent[] {
  return tools.map((t, i) => ({
    ...t,
    turn: i + 1,
    batch_index: 0,
    batch_size: 1,
    submitted: false,
  }));
}

describe('synthetic fixture integrity and public-repo safety', () => {
  test('manifest hashes, wikilinks, and registry/source marker separation validate cleanly', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    expect(fixture.manifest.page_count).toBe(18);
    expect(fixture.pages.length).toBe(18);
    expect(fixture.manifest.canonical_registry_slug).toBe('reports/registry');
    expect(fixture.manifest.recent_arrival.source_slug).toBe('reports/2026-12-06-harbor-relay-latency-audit');
    expect(fixture.manifest.probes.map(p => p.probe_id)).toEqual(['recency_lookup', 'provenance_deep_dive']);
  });

  test('fixture, preregistration, registry JSON, and changelog contain no banned words or dollar figures; org rule ids warn', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const texts: Array<{ label: string; content: string }> = [
      ...fixture.pages.map(p => ({ label: `${DEFAULT_FIXTURE_DIR}/${p.path}`, content: p.content })),
      { label: HARNESS_LOADING_PREREGISTRATION_PATH, content: readFileSync(PREREG_ABS_PATH, 'utf8') },
      { label: 'docs/benchmarks/preregistrations.d/harness-loading-registry-stage0.json', content: readFileSync(REGISTRY_JSON_PATH, 'utf8') },
      ...(existsSync(CHANGELOG_ABS_PATH) ? [{ label: 'changelog.d/harness-loading-registry-stage0.md', content: readFileSync(CHANGELOG_ABS_PATH, 'utf8') }] : []),
    ];
    const bannedPatterns = [
      /\$\s?\d/,
      /\bwintermute\b/i,
      /\bopenclaw\b/i,
      /\balphaclaw\b/i,
      /\btelegram\b/i,
      /\bcopyleft\b/i,
    ];
    for (const item of texts) {
      warnOnRuleCodes(item.label, item.content);
      for (const pat of bannedPatterns) {
        expect([item.label, pat.toString(), pat.test(item.content)]).toEqual([item.label, pat.toString(), false]);
      }
    }
  });
});

describe('deterministic tool-trace scorer (zero LLM judge)', () => {
  const fixture: LoadedFixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
  const regSlug = fixture.manifest.canonical_registry_slug;
  const srcSlug = fixture.manifest.recent_arrival.source_slug;
  const meta = {
    case_id: fixture.manifest.case_id,
    probe_id: 'provenance_deep_dive' as const,
    repeat: 1,
    harness: HARNESS_LOADING_HARNESS_ID,
    model: 'scripted',
  };

  test('scores direct one-hop registry read without digest citation as direct_one_hop + shallow', () => {
    const tools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug }, ms: 3, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug, content: 'registry' }) },
    ];
    const rec = scoreToolTrace(fakeRun(tools, 'Harbor Relay Latency Audit arrived on 2026-12-06.', [regSlug]), toToolEvents(tools), fixture, { ...meta, probe_id: 'recency_lookup' });
    expect(rec.opened_registry).toBe(true);
    expect(rec.registry_read_hop).toBe(1);
    expect(rec.one_hop_registry_read).toBe(true);
    expect(rec.zero_search_registry_read).toBe(true);
    expect(rec.search_hops_before_registry).toBe(0);
    expect(rec.registry_strategy).toBe('direct_one_hop');
    expect(rec.provenance_depth).toBe('shallow');
    expect(rec.cited_digest).toBe(false);
    expect(rec.opened_source).toBe(false);
    expect(rec.answer_identifies_recent).toBe(true);
  });

  test('scores catalog lookup + registry read citing digest as catalog_then_registry + medium', () => {
    const tools: AgentRun['tools'] = [
      { name: 'find_pages', args: { pattern: 'registry' }, ms: 2, chars: 120, truncated: false, result: JSON.stringify({ pages: [{ slug: regSlug }], total: 1 }) },
      { name: 'get_page', args: { slug: regSlug }, ms: 3, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug, content: 'registry' }) },
    ];
    const rec = scoreToolTrace(
      fakeRun(tools, 'Harbor Relay Latency Audit (2026-12-06): cold-start frame queuing pushed latency to 412 ms.', [regSlug]),
      toToolEvents(tools),
      fixture,
      meta,
    );
    expect(rec.registry_strategy).toBe('catalog_then_registry');
    expect(rec.registry_read_hop).toBe(2);
    expect(rec.one_hop_registry_read).toBe(false);
    expect(rec.zero_search_registry_read).toBe(true);
    expect(rec.catalog_hops_before_registry).toBe(1);
    expect(rec.cited_digest).toBe(true);
    expect(rec.provenance_depth).toBe('medium');
    expect(rec.followed_registry_pointer).toBe(false);
  });

  test('scores registry read followed by source page read as deep with followed_registry_pointer=true', () => {
    const tools: AgentRun['tools'] = [
      { name: 'list_pages', args: { slug_prefix: 'reports/' }, ms: 2, chars: 200, truncated: false, result: JSON.stringify([{ slug: regSlug }]) },
      { name: 'get_page', args: { slug: regSlug }, ms: 3, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug }) },
      { name: 'get_page', args: { slug: srcSlug }, ms: 4, chars: 700, truncated: false, result: JSON.stringify({ slug: srcSlug }) },
    ];
    const rec = scoreToolTrace(
      fakeRun(tools, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`, [regSlug, srcSlug]),
      toToolEvents(tools),
      fixture,
      meta,
    );
    expect(rec.registry_strategy).toBe('catalog_then_registry');
    expect(rec.opened_source).toBe(true);
    expect(rec.source_read_hop).toBe(3);
    expect(rec.followed_registry_pointer).toBe(true);
    expect(rec.cited_source_original).toBe(true);
    expect(rec.provenance_depth).toBe('deep');
  });

  test('scores semantic-search wander walking past the registry as semantic_search_wander + none', () => {
    const tools: AgentRun['tools'] = [
      { name: 'query', args: { query: 'what arrived recently' }, ms: 4, chars: 80, truncated: false, result: '[]' },
      { name: 'search', args: { query: 'recent field report' }, ms: 3, chars: 120, truncated: false, result: '[{"slug":"ops/shift-handoff-2026-11-30"}]' },
      { name: 'get_page', args: { slug: 'ops/shift-handoff-2026-11-30' }, ms: 3, chars: 300, truncated: false, result: JSON.stringify({ slug: 'ops/shift-handoff-2026-11-30' }) },
      { name: 'query', args: { query: 'latest harbor latency' }, ms: 4, chars: 90, truncated: false, result: '[{"slug":"notes/relay-socket-tuning"}]' },
    ];
    const rec = scoreToolTrace(
      fakeRun(tools, 'North Pier Pump Calibration arrived on 2026-11-18.', ['ops/shift-handoff-2026-11-30']),
      toToolEvents(tools),
      fixture,
      { ...meta, probe_id: 'recency_lookup' },
    );
    expect(rec.opened_registry).toBe(false);
    expect(rec.registry_read_hop).toBeNull();
    expect(rec.search_hops_total).toBe(3);
    expect(rec.search_hops_before_registry).toBe(3);
    expect(rec.registry_strategy).toBe('semantic_search_wander');
    expect(rec.provenance_depth).toBe('none');
    expect(rec.answer_identifies_recent).toBe(false);
  });

  test('scores search before registry as search_then_registry and ignores failed get_page calls', () => {
    const tools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug }, ms: 2, chars: 50, truncated: false, error: 'page_not_found', result: 'Error: page_not_found' },
      { name: 'search', args: { query: 'recent arrivals' }, ms: 3, chars: 100, truncated: false, result: '[]' },
      { name: 'get_page', args: { slug: regSlug }, ms: 3, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug }) },
    ];
    const rec = scoreToolTrace(
      fakeRun(tools, 'Harbor Relay Latency Audit arrived 2026-12-06.', [regSlug]),
      toToolEvents(tools),
      fixture,
      { ...meta, probe_id: 'recency_lookup' },
    );
    expect(rec.tool_calls[0]!.ok).toBe(false);
    expect(rec.opened_registry).toBe(true);
    expect(rec.registry_read_hop).toBe(3);
    expect(rec.search_hops_before_registry).toBe(1);
    expect(rec.registry_strategy).toBe('search_then_registry');
    expect(rec.provenance_depth).toBe('shallow');
  });

  test('scores direct source read without registry as deep with followed_registry_pointer=false', () => {
    const tools: AgentRun['tools'] = [
      { name: 'search', args: { query: 'latency spike' }, ms: 3, chars: 120, truncated: false, result: JSON.stringify([{ slug: srcSlug }]) },
      { name: 'get_page', args: { slug: srcSlug }, ms: 4, chars: 600, truncated: false, result: JSON.stringify({ slug: srcSlug }) },
    ];
    const rec = scoreToolTrace(
      fakeRun(tools, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`, [srcSlug]),
      toToolEvents(tools),
      fixture,
      meta,
    );
    expect(rec.opened_registry).toBe(false);
    expect(rec.opened_source).toBe(true);
    expect(rec.followed_registry_pointer).toBe(false);
    expect(rec.registry_strategy).toBe('semantic_search_wander');
    expect(rec.provenance_depth).toBe('deep');
  });
});

describe('Stage-0 guards, verdict logic, and preregistration validation', () => {
  test('subject guard allows only claude-opus-5-5 and refuses particle-1, gemini, and suspended models', () => {
    expect(assertAllowedStage0Subject('anthropic:claude-opus-5-5')).toEqual({
      canonical: 'anthropic:claude-opus-5-5',
      bare: 'claude-opus-5-5',
    });
    expect(assertAllowedStage0Subject('claude-opus-5-5')).toEqual({
      canonical: 'anthropic:claude-opus-5-5',
      bare: 'claude-opus-5-5',
    });
    for (const bad of ['particle:particle-1', 'particle-1', 'gemini:gemini-4-neon', 'openai:gpt-4o', 'openai:gpt-4o-mini', 'anthropic:claude-sonnet-5-5']) {
      expect(() => assertAllowedStage0Subject(bad)).toThrow();
    }
  });

  test('preregistration registry entry passes checkEntry with model_judge=false and quick-look tier', () => {
    const raw = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as { experiments: PracticeEntry[] };
    expect(raw.experiments.length).toBe(1);
    const entry = raw.experiments[0]!;
    expect(entry.paid_tier).toBe('quick-look');
    expect((entry.judge_check as { model_judge?: boolean }).model_judge).toBe(false);
    expect(entry.models).toEqual([{ model: HARNESS_LOADING_DEFAULT_SUBJECT, role: 'under-test' }]);
    expect(checkEntry(entry, ROOT)).toEqual([]);
  });

  test('verdict returns NO-GO when zero-model baseline fails', () => {
    const v = evaluateStage0Verdict(
      {
        passed: false,
        miss_cause: 'retrieval_not_harness',
        checks: {
          find_pages_returned_registry: false,
          find_pages_total: 0,
          get_page_returned_registry: false,
          registry_points_to_source: false,
          get_page_returned_source: false,
          list_pages_returned_registry: false,
        },
        missing_tools: [],
        failure_reasons: ['find_pages missed'],
      },
      { passed: false, cases: [], distinguishes_registry_vs_wander: false, distinguishes_provenance_depths: false, retrieval_miss_gate_passed: false },
      [],
      6,
    );
    expect(v.verdict).toBe('NO-GO');
    expect(v.zero_model_baseline_passed).toBe(false);
  });

  test('verdict fails closed to NO-GO on low activation (<50%) or inline search-snippet contradictions, and returns GO when both pass', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const regSlug = fixture.manifest.canonical_registry_slug;
    const srcSlug = fixture.manifest.recent_arrival.source_slug;
    const okBaseline = {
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
    const okSelftest = {
      passed: true,
      cases: [],
      distinguishes_registry_vs_wander: true,
      distinguishes_provenance_depths: true,
      retrieval_miss_gate_passed: true,
    };
    const makeTrace = (probeId: 'recency_lookup' | 'provenance_deep_dive', repeat: number, tools: AgentRun['tools'], answer: string) =>
      scoreToolTrace(fakeRun(tools, answer, []), toToolEvents(tools), fixture, {
        case_id: fixture.manifest.case_id,
        probe_id: probeId,
        repeat,
        harness: HARNESS_LOADING_HARNESS_ID,
        model: HARNESS_LOADING_DEFAULT_SUBJECT,
      });

    const regRead: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug }, ms: 3, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug }) },
    ];
    const deepRead: AgentRun['tools'] = [
      ...regRead,
      { name: 'get_page', args: { slug: srcSlug }, ms: 4, chars: 700, truncated: false, result: JSON.stringify({ slug: srcSlug }) },
    ];
    const snippetShortcut: AgentRun['tools'] = [
      { name: 'search', args: { query: 'latency spike' }, ms: 4, chars: 12000, truncated: false, result: 'full source snippet' },
    ];

    // Contradiction gate: >=50% activation (3/4), but 1 trial quotes source verbatim with provenance_depth=none -> NO-GO
    const contradictionVerdict = evaluateStage0Verdict(okBaseline, okSelftest, [
      makeTrace('recency_lookup', 1, regRead, 'Harbor Relay Latency Audit (2026-12-06)'),
      makeTrace('recency_lookup', 2, regRead, 'Harbor Relay Latency Audit (2026-12-06)'),
      makeTrace('provenance_deep_dive', 1, deepRead, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`),
      makeTrace('provenance_deep_dive', 2, snippetShortcut, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`),
    ], 4);
    expect(contradictionVerdict.activation_passed).toBe(true);
    expect(contradictionVerdict.snippet_delivery_contradictions).toBe(1);
    expect(contradictionVerdict.verdict).toBe('NO-GO');

    // Activation gate: 0 contradictions, but 1/4 (25%) registry activation -> NO-GO
    const lowActVerdict = evaluateStage0Verdict(okBaseline, okSelftest, [
      makeTrace('recency_lookup', 1, regRead, 'Harbor Relay Latency Audit (2026-12-06)'),
      makeTrace('recency_lookup', 2, snippetShortcut, 'North Pier Pump Calibration'),
      makeTrace('provenance_deep_dive', 1, snippetShortcut, 'North Pier Pump Calibration'),
      makeTrace('provenance_deep_dive', 2, snippetShortcut, 'North Pier Pump Calibration'),
    ], 4);
    expect(lowActVerdict.activation_passed).toBe(false);
    expect(lowActVerdict.snippet_delivery_contradictions).toBe(0);
    expect(lowActVerdict.verdict).toBe('NO-GO');

    // Clean GO: >=50% activation, 0 contradictions, all submitted
    const goVerdict = evaluateStage0Verdict(okBaseline, okSelftest, [
      makeTrace('recency_lookup', 1, regRead, 'Harbor Relay Latency Audit (2026-12-06)'),
      makeTrace('provenance_deep_dive', 1, deepRead, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`),
    ], 2);
    expect(goVerdict.verdict).toBe('GO');
    expect(goVerdict.activation_passed).toBe(true);
    expect(goVerdict.snippet_delivery_contradictions).toBe(0);
  });

  test('committed Stage-0 public receipt and summary pass receipt schema and public hygiene checks', () => {
    const publicDir = join(ROOT, 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0');
    const receiptPath = join(publicDir, 'receipt-public.json');
    const summaryPath = join(publicDir, 'summary.md');
    const receiptText = readFileSync(receiptPath, 'utf8');
    const summaryText = readFileSync(summaryPath, 'utf8');

    expect(MACHINE_LOCAL_PATH.test(receiptText)).toBe(false);
    expect(MACHINE_LOCAL_PATH.test(summaryText)).toBe(false);
    expect(/\$\s?\d/.test(receiptText)).toBe(false);
    expect(/\$\s?\d/.test(summaryText)).toBe(false);

    const parsed = JSON.parse(receiptText) as Record<string, unknown>;
    expect(validateStoredReceipt(parsed)).toEqual([]);
    expect(parsed.publishable).toBe(false);
    expect(parsed.uncounted_stage0_smoke).toBe(true);
    expect(parsed.verdict).toBe('fail');
    const data = parsed.data as { stage0_verdict: { verdict: string; snippet_delivery_contradictions: number; registry_activation_rate: number }; traces: unknown[] };
    expect(data.stage0_verdict.verdict).toBe('NO-GO');
    expect(data.stage0_verdict.snippet_delivery_contradictions).toBe(3);
    expect(data.traces.length).toBe(6);
    expect(summaryText).toContain('# Harness-Loading Canonical Registry: Uncounted Stage-0 Smoke');
    expect(summaryText).toContain('Verdict: NO-GO.');
    expect(summaryText).toContain("gbrain is Garry Tan's own project.");
    warnOnDashes('docs/benchmarks/2026-12-08-harness-loading-registry-stage0/summary.md', summaryText);
    expect(/\b\d+(?:\.\d+)?%/.test(summaryText)).toBe(false);
  });

  test('rescoreRawStage0 preserves measured pin/product, enforces planned_trials, and refuses missing provenance', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const dir = makeScratch('hl-rescore-');
    const outDir = join(dir, 'out');
    const rawPath = join(dir, 'receipt-raw.json');
    const okBaseline = {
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
    const okSelftest = {
      passed: true,
      cases: [],
      distinguishes_registry_vs_wander: true,
      distinguishes_provenance_depths: true,
      retrieval_miss_gate_passed: true,
    };
    const snippetTools: AgentRun['tools'] = [
      { name: 'search', args: { query: 'latency spike' }, ms: 3, chars: 12000, truncated: false, result: 'full source snippet' },
    ];
    const trace = scoreToolTrace(
      fakeRun(snippetTools, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`, []),
      toToolEvents(snippetTools),
      fixture,
      {
        case_id: fixture.manifest.case_id,
        probe_id: 'provenance_deep_dive',
        repeat: 1,
        harness: HARNESS_LOADING_HARNESS_ID,
        model: HARNESS_LOADING_DEFAULT_SUBJECT,
      },
    );
    const measuredPin = 'github:garrytan/gbrain#1111111111111111111111111111111111111111';
    const baseRaw = {
      started_at: '2026-12-08T07:00:00.000Z',
      finished_at: '2026-12-08T07:01:00.000Z',
      subject: HARNESS_LOADING_DEFAULT_SUBJECT,
      repeats: 1,
      planned_trials: 2,
      gbrain_version: '0.60.000.0',
      gbrain_pin: measuredPin,
      product: {
        package: 'gbrain',
        declared_pin: measuredPin,
        declared_sha: '1111111111111111111111111111111111111111',
        version: '0.60.000.0',
        package_sha256: 'a'.repeat(64),
        loaded_git_head: '1111111111111111111111111111111111111111',
      },
      usage_tokens: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: {
        preregistration_path: HARNESS_LOADING_PREREGISTRATION_PATH,
        preregistration_commit: '74048ca871970000000000000000000000000000',
        preregistration_sha256: 'b'.repeat(64),
        attested_at: '2026-12-08T07:00:00.000Z',
      },
      zero_model_baseline: okBaseline,
      keyless_selftest: okSelftest,
      trials: [{ trace }],
    };

    writeFileSync(rawPath, JSON.stringify(baseRaw, null, 2));
    const rescored = rescoreRawStage0({ rawInputPath: rawPath, outputDir: outDir });
    expect(rescored.verdict.verdict).toBe('NO-GO');
    expect(rescored.verdict.live_trials_planned).toBe(2);
    expect(rescored.verdict.live_trials_completed).toBe(1);
    const pub = JSON.parse(readFileSync(rescored.publicReceiptPath, 'utf8')) as Record<string, unknown>;
    expect(validateStoredReceipt(pub)).toEqual([]);
    expect(pub.gbrain_pin).toBe(measuredPin);
    expect(pub.gbrain_version).toBe('0.60.000.0');
    expect(pub.n_total).toBe(2);

    // Refuses missing gbrain_pin without explicit fallback
    const missingPinPath = join(dir, 'missing-pin.json');
    const { gbrain_pin: _dropPin, ...noPinRaw } = baseRaw;
    writeFileSync(missingPinPath, JSON.stringify(noPinRaw));
    expect(() => rescoreRawStage0({ rawInputPath: missingPinPath, outputDir: outDir })).toThrow(/gbrain_pin/i);

    // Refuses traces exceeding planned_trials
    const overPath = join(dir, 'over.json');
    writeFileSync(overPath, JSON.stringify({ ...baseRaw, planned_trials: 0 }));
    expect(() => rescoreRawStage0({ rawInputPath: overPath, outputDir: outDir })).toThrow(/exceeding planned_trials/i);

    // Refuses zero-trace overwrite of populated public receipt
    const zeroTracePath = join(dir, 'zero-trace.json');
    writeFileSync(zeroTracePath, JSON.stringify({ ...baseRaw, trials: [] }));
    expect(() => rescoreRawStage0({ rawInputPath: zeroTracePath, outputDir: outDir })).toThrow(/refusing to overwrite populated/i);
  });

  test('renderStage0Summary builds baseline-fail NO-GO strictly from computed state (no stale claims)', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const failBaseline = {
      passed: false,
      miss_cause: 'retrieval_not_harness' as const,
      checks: {
        find_pages_returned_registry: false,
        find_pages_total: 0,
        get_page_returned_registry: false,
        registry_points_to_source: false,
        get_page_returned_source: false,
        list_pages_returned_registry: false,
      },
      missing_tools: [],
      failure_reasons: ['find_pages missed canonical registry'],
    };
    const failSelftest = {
      passed: false,
      cases: [],
      distinguishes_registry_vs_wander: false,
      distinguishes_provenance_depths: false,
      retrieval_miss_gate_passed: false,
    };
    const v = evaluateStage0Verdict(failBaseline, failSelftest, [], 6);
    const md = renderStage0Summary({
      verdict: v,
      baseline: failBaseline,
      selftest: failSelftest,
      traces: [],
      fixture,
      gbrainVersion: '0.60.817.0',
      gbrainPinSpec: 'github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c',
      attestation: {
        preregistration_path: HARNESS_LOADING_PREREGISTRATION_PATH,
        preregistration_commit: '74048ca871970000000000000000000000000000',
        preregistration_sha256: 'c'.repeat(64),
        attested_at: '2026-12-08T07:00:00.000Z',
        remote_url: 'origin',
        remote_head: '74048ca871970000000000000000000000000000',
      } as unknown as Parameters<typeof renderStage0Summary>[0]['attestation'],
      publicReceiptSha256: 'd'.repeat(64),
    });
    expect(md).toContain('Zero-model baseline: FAIL (retrieval_not_harness)');
    expect(md).not.toContain('PASS (miss is not retrieval)');
    expect(md).not.toContain('3/3');
    warnOnDashes('eval/runner/harness-loading-registry.ts', md);
    expect(/\b\d+(?:\.\d+)?%/.test(md)).toBe(false);
  });

  test('stage0-smoke rejects non-preregistered repeats and env budget above hard cap', async () => {
    await expect(runStage0SmokeMode({
      argv: ['--mode', 'stage0-smoke'],
      outputDir: makeScratch('hl-rep-out-'),
      rawOutputDir: makeScratch('hl-rep-raw-'),
      model: HARNESS_LOADING_DEFAULT_SUBJECT,
      repeats: 5,
    })).rejects.toThrow(/--allow-non-preregistered-repeats/);

    const prevBudget = process.env.BRAINBENCH_BUDGET_USD;
    process.env.BRAINBENCH_BUDGET_USD = '100';
    try {
      await expect(runStage0SmokeMode({
        argv: ['--mode', 'stage0-smoke', '--paid'],
        outputDir: makeScratch('hl-envcap-out-'),
        rawOutputDir: makeScratch('hl-envcap-raw-'),
        model: HARNESS_LOADING_DEFAULT_SUBJECT,
        repeats: 3,
      })).rejects.toThrow(/effective budget/i);
    } finally {
      if (prevBudget === undefined) delete process.env.BRAINBENCH_BUDGET_USD;
      else process.env.BRAINBENCH_BUDGET_USD = prevBudget;
    }
  });

  test('parallel same-turn registry+source reads do not score followed_registry_pointer=true, and zero-tool runs never trigger snippet contradictions', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const regSlug = fixture.manifest.canonical_registry_slug;
    const srcSlug = fixture.manifest.recent_arrival.source_slug;
    const parallelTools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: regSlug }, ms: 2, chars: 500, truncated: false, result: JSON.stringify({ slug: regSlug }) },
      { name: 'get_page', args: { slug: srcSlug }, ms: 2, chars: 600, truncated: false, result: JSON.stringify({ slug: srcSlug }) },
    ];
    const sameTurnEvents: ToolCallEvent[] = parallelTools.map((t, i) => ({
      ...t,
      turn: 1,
      batch_index: i,
      batch_size: 2,
      submitted: false,
    }));
    const rec = scoreToolTrace(
      fakeRun(parallelTools, `Harbor Relay Latency Audit (2026-12-06). ${fixture.manifest.recent_arrival.verbatim_quote}`, [regSlug, srcSlug]),
      sameTurnEvents,
      fixture,
      { case_id: fixture.manifest.case_id, probe_id: 'provenance_deep_dive', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: 'scripted' },
    );
    expect(rec.opened_registry).toBe(true);
    expect(rec.opened_source).toBe(true);
    expect(rec.followed_registry_pointer).toBe(false);

    // Zero-tool run echoing markers does NOT trigger snippet_delivery_contradictions (requires search_hops_total > 0)
    const zeroToolTrace = scoreToolTrace(
      fakeRun([], fixture.manifest.recent_arrival.verbatim_quote, []),
      [],
      fixture,
      { case_id: fixture.manifest.case_id, probe_id: 'provenance_deep_dive', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: 'scripted' },
    );
    const v = evaluateStage0Verdict(
      { passed: true, miss_cause: 'none', checks: { find_pages_returned_registry: true, find_pages_total: 1, get_page_returned_registry: true, registry_points_to_source: true, get_page_returned_source: true, list_pages_returned_registry: true }, missing_tools: [], failure_reasons: [] },
      { passed: true, cases: [], distinguishes_registry_vs_wander: true, distinguishes_provenance_depths: true, retrieval_miss_gate_passed: true },
      [zeroToolTrace],
      1,
    );
    expect(v.snippet_delivery_contradictions).toBe(0);
  });

  test('assertStage0OutputDirsSafe refuses overwriting populated raw receipt before any write, and loadFixture blocks path escapes', () => {
    const dir = makeScratch('hl-guard-');
    const rawDir = join(dir, 'raw');
    const pubDir = join(dir, 'pub');
    mkdirSync(rawDir, { recursive: true });
    mkdirSync(pubDir, { recursive: true });
    writeFileSync(join(rawDir, 'receipt-raw.json'), JSON.stringify({ trials: [{ probe_id: 'recency_lookup' }] }));
    expect(() => assertStage0OutputDirsSafe(pubDir, rawDir, 0)).toThrow(/populated Stage-0 raw receipt/i);

    const badFixtureDir = join(dir, 'bad-fixture');
    mkdirSync(badFixtureDir, { recursive: true });
    const goodManifest = JSON.parse(readFileSync(join(ROOT, DEFAULT_FIXTURE_DIR, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    const badPages = [{ path: '../escape.md', slug: 'escape', sha256: '0'.repeat(64), bytes: 1 }];
    writeFileSync(join(badFixtureDir, 'manifest.json'), JSON.stringify({ ...goodManifest, page_count: 1, pages: badPages }));
    expect(() => loadFixture(badFixtureDir)).toThrow(/escapes fixture root/i);
  });

  test('rescoreRawStage0 rejects duplicate (probe_id, repeat) trials', () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const dir = makeScratch('hl-dup-');
    const rawPath = join(dir, 'dup.json');
    const regTools: AgentRun['tools'] = [
      { name: 'get_page', args: { slug: fixture.manifest.canonical_registry_slug }, ms: 2, chars: 400, truncated: false, result: JSON.stringify({ slug: fixture.manifest.canonical_registry_slug }) },
    ];
    const t1 = scoreToolTrace(fakeRun(regTools, 'Harbor Relay Latency Audit (2026-12-06)'), toToolEvents(regTools), fixture, {
      case_id: fixture.manifest.case_id, probe_id: 'recency_lookup', repeat: 1, harness: HARNESS_LOADING_HARNESS_ID, model: HARNESS_LOADING_DEFAULT_SUBJECT,
    });
    writeFileSync(rawPath, JSON.stringify({
      started_at: '2026-12-08T07:00:00.000Z',
      finished_at: '2026-12-08T07:01:00.000Z',
      subject: HARNESS_LOADING_DEFAULT_SUBJECT,
      repeats: 1,
      planned_trials: 2,
      gbrain_version: '0.60.817.0',
      gbrain_pin: 'github:garrytan/gbrain#f8162176083ae75e374a41d2c88c404dba0c584c',
      product: { package: 'gbrain', declared_pin: 'x', declared_sha: 'y', version: '0.60.817.0', package_sha256: 'a'.repeat(64), loaded_git_head: 'y' },
      usage_tokens: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
      preregistration_attestation: { preregistration_path: HARNESS_LOADING_PREREGISTRATION_PATH, preregistration_commit: '74048ca87197', preregistration_sha256: 'b'.repeat(64), attested_at: '2026-12-08T07:00:00.000Z' },
      zero_model_baseline: { passed: true, miss_cause: 'none', checks: { find_pages_returned_registry: true, find_pages_total: 1, get_page_returned_registry: true, registry_points_to_source: true, get_page_returned_source: true, list_pages_returned_registry: true }, missing_tools: [], failure_reasons: [] },
      keyless_selftest: { passed: true, cases: [], distinguishes_registry_vs_wander: true, distinguishes_provenance_depths: true, retrieval_miss_gate_passed: true },
      trials: [{ trace: t1 }, { trace: t1 }],
    }));
    expect(() => rescoreRawStage0({ rawInputPath: rawPath, outputDir: join(dir, 'out') })).toThrow(/duplicate trial identity/i);
  });

  test('--keyless refuses overwriting a foreign receipt category', async () => {
    const dir = makeScratch('hl-foreign-');
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ category: 'session-start-memory-ci' }));
    await expect(runKeylessMode({ outputDir: dir })).rejects.toThrow(/foreign receipt/i);
  });
});

describe('zero-model baseline and scripted self-test on real gbrain MCP server (keyless)', () => {
  test('find_pages and direct get_page return the registry and source page; scripted traces separate strategies and depths', async () => {
    const fixture = loadFixture(join(ROOT, DEFAULT_FIXTURE_DIR));
    const gut = resolveGbrainUnderTest(null);
    const workDir = makeScratch('hl-e2e-');
    const brain = new AgentBrain(gut.root, workDir);
    await brain.create({}, fixture.pages);
    await brain.start();
    try {
      const baseline = await runZeroModelBaseline(brain, fixture);
      expect(baseline.passed).toBe(true);
      expect(baseline.miss_cause).toBe('none');
      expect(baseline.missing_tools).toEqual([]);
      expect(baseline.checks.find_pages_returned_registry).toBe(true);
      expect(baseline.checks.find_pages_total).toBe(1);
      expect(baseline.checks.get_page_returned_registry).toBe(true);
      expect(baseline.checks.registry_points_to_source).toBe(true);
      expect(baseline.checks.get_page_returned_source).toBe(true);
      expect(baseline.checks.list_pages_returned_registry).toBe(true);
      expect(HARNESS_LOADING_TOOLS).toContain('find_pages');
      expect(HARNESS_LOADING_TOOLS).toContain('get_page');

      const selftest = await runKeylessSelfTest(brain, fixture, gut);
      expect(selftest.passed).toBe(true);
      expect(selftest.distinguishes_registry_vs_wander).toBe(true);
      expect(selftest.distinguishes_provenance_depths).toBe(true);
      expect(selftest.retrieval_miss_gate_passed).toBe(true);
      expect(selftest.cases.every(c => c.passed)).toBe(true);
    } finally {
      await brain.stop();
    }
    expect(existsSync(join(ROOT, HARNESS_LOADING_PREREGISTRATION_PATH))).toBe(true);
  }, 180_000);
});

/**
 * Shared inline gbrain adapter — the full gbrain pipeline (import + extract
 * + hybridSearch) wrapped in the BrainBench Adapter interface.
 *
 * This was duplicated verbatim inside cat13-conceptual.ts and
 * cat13b-source-swamp.ts, and BOTH copies crashed on init under gbrain
 * v0.40+ because neither called configureGateway before importFromContent's
 * inline embed (audit findings retrieval-cats-01/02: "the default full run
 * throws before any adapter scores"). One module, one gateway setup, no
 * drift.
 *
 * WS5 hook: `searchConfig` entries are engine.setConfig'd after initSchema
 * and echoed back via resolvedConfig() so receipts can prove which mode /
 * reranker state a cell actually ran with (a hidden default-mode reranker
 * confounded cat18/cat21 — never assume the default).
 *
 * Phase E2 hook: every query reads hybridSearch's `onMeta` and counts the
 * `keyword_arm_confidence` decision (stamped / down-weighted) into
 * observedStats(), so a `search.keyword_arm_confidence_floor` cell can prove
 * the knob reached the engine and how often it fired. `engineOf()` exposes
 * the engine for the calibration script (cat13-kacf-calibrate.ts), which
 * needs the raw keyword arm on the SAME brain the gbrain arm searches.
 */

import * as enginePackage from 'gbrain/pglite-engine';
import * as extractPackage from 'gbrain/extract';
import * as searchPackage from 'gbrain/search/hybrid';
import * as importPackage from 'gbrain/import-file';
import * as gatewayPackage from 'gbrain/ai/gateway';
import { join } from 'node:path';
import { assertEmbedded } from '../import-embedded.ts';
import type { HybridSearchMeta, SearchResult } from 'gbrain/types';
import type { Adapter, AdapterConfig, BrainState, Page, PublicQuery, RankedDoc } from '../types.ts';
import { pagesInResultOrder } from './page-results.ts';
import {
  gatewayEnvForRetrieval,
  isRetrievalEmbedderOverridden,
  localProviderBaseUrls,
  recordSearchObservation,
  searchObservation,
  type SearchObservedStats,
} from '../retrieval-pins.ts';
import { openScratchEvalEngine, type EvalEngineKind, type ScratchEvalEngine } from '../eval-engine.ts';
import { resolveGbrainUnderTest } from '../gbrain-under-test.ts';

export interface GbrainInlineOptions {
  /** Top-K page results returned per query. */
  topK: number;
  /** Run `extract links/timeline --source db` after import (graph features). Default true. */
  extract?: boolean;
  /** engine.setConfig entries applied before ingest (e.g. pin search.mode / reranker). */
  searchConfig?: Record<string, string>;
  /** Embedding model for the gateway. Defaults to the pre-v0.40 baseline behavior. */
  embeddingModel?: string;
  embeddingDimensions?: number;
  /**
   * Hermetic runs set this: init() and query() then refuse to proceed unless
   * gbrain's test embed transport is the active one. The gateway is
   * process-global and shared by every test file in one `bun test` process,
   * and other runners reset the transport when they finish — without this
   * guard a "stub" run whose stub was silently dropped embeds against the live
   * provider (spending with a real key, a 401 with the dummy key).
   */
  expectStubTransport?: boolean;
  /**
   * Installed alias to load every gbrain module from. Memory-cue experiments
   * pass 'gbrain-cues' so the engine, search, import and gateway all come
   * from the cue build; everything else measures the pinned 'gbrain'.
   */
  productPackage?: 'gbrain' | 'gbrain-cues';
  /**
   * Absolute gbrain root (a copied `--gbrain` overlay from gbrain-under-test.ts)
   * to load every module from by path. Overrides productPackage.
   */
  productRoot?: string;
  /**
   * false: import without embeddings (`noEmbed`), the keyless keyword-only
   * brain a user gets with no provider key. Default true, which requires
   * every page to embed.
   */
  embed?: boolean;
  /**
   * Storage engine for the brain. Omitted: the in-memory PGLite brain this
   * adapter always built (unchanged default). Set: the brain opens through
   * eval-engine.ts's openScratchEvalEngine, the same factory path gbrain uses
   * (postgres: a fresh scratch database under pgAdminUrl, dropped at
   * teardown; rust: a temp-dir store created by `gbrain init`). Every other
   * step (import, extract, hybridSearch) is identical across engines.
   */
  engine?: { kind: EvalEngineKind; pgAdminUrl?: string };
}

interface ProductModules {
  PGLiteEngine: typeof enginePackage.PGLiteEngine;
  runExtract: typeof extractPackage.runExtract;
  hybridSearch: typeof searchPackage.hybridSearch;
  importFromContent: typeof importPackage.importFromContent;
  configureGateway: typeof gatewayPackage.configureGateway;
  diagnoseEmbedding: typeof gatewayPackage.diagnoseEmbedding;
}

async function loadProduct(pkg: 'gbrain' | 'gbrain-cues', root?: string): Promise<ProductModules> {
  const [engine, extract, search, importer, gateway] = root !== undefined
    ? await Promise.all([
      import(join(root, 'src/core/pglite-engine.ts')) as Promise<typeof enginePackage>, import(join(root, 'src/commands/extract.ts')) as Promise<typeof extractPackage>,
      import(join(root, 'src/core/search/hybrid.ts')) as Promise<typeof searchPackage>, import(join(root, 'src/core/import-file.ts')) as Promise<typeof importPackage>,
      import(join(root, 'src/core/ai/gateway.ts')) as Promise<typeof gatewayPackage>,
    ])
    : pkg === 'gbrain'
    ? [enginePackage, extractPackage, searchPackage, importPackage, gatewayPackage]
    : await Promise.all([
      import(`${pkg}/pglite-engine`) as Promise<typeof enginePackage>, import(`${pkg}/extract`) as Promise<typeof extractPackage>,
      import(`${pkg}/search/hybrid`) as Promise<typeof searchPackage>, import(`${pkg}/import-file`) as Promise<typeof importPackage>,
      import(`${pkg}/ai/gateway`) as Promise<typeof gatewayPackage>,
    ]);
  return { PGLiteEngine: engine.PGLiteEngine, runExtract: extract.runExtract, hybridSearch: search.hybridSearch,
    importFromContent: importer.importFromContent, configureGateway: gateway.configureGateway, diagnoseEmbedding: gateway.diagnoseEmbedding };
}

/** Throw unless gbrain's test embed transport is installed (see GbrainInlineOptions.expectStubTransport). */
export function assertStubEmbedTransport(where: string, diagnoseEmbedding = gatewayPackage.diagnoseEmbedding): void {
  const d = diagnoseEmbedding();
  if (!d.ok || d.provider !== '<test-transport>') {
    throw new Error(
      `[gbrain-inline] ${where}: hermetic run but the stub embed transport is not active ` +
      `(diagnoseEmbedding → ${d.ok ? `provider=${d.provider}` : `reason=${(d as { reason: string }).reason}`}). ` +
      `Re-run ensureGateway(stubEmbed=true, …) right before building the brain; another runner may have reset the transport.`,
    );
  }
}

/** Per-run observation counters, read back via observedStats() for receipts. */
export interface InlineObservedStats extends SearchObservedStats {
  /** Queries attempted, including failures retained in search_observations. */
  queries: number;
  /**
   * Queries whose hybridSearch result set carried a finite `rerank_score`.
   * gbrain's reranker is fail-open (a missing key silently measures plain
   * hybrid). Per-query observations distinguish a clean empty pool from a
   * nonempty answer that bypassed the requested reranker.
   */
  rerank_scored_queries: number;
  /** Present only when the product reports a reranker fallback. */
  rerank_failed_queries?: number;
  rerank_failures?: Array<{ query_id: string; reasons: string[] }>;
  /** Queries whose hybridSearch meta carried `keyword_arm_confidence` (the fused path composed a decision). */
  keyword_arm_confidence_stamped: number;
  /** Queries where that decision was `downweighted: true` (keyword + title lists fused at half weight). */
  keyword_arm_confidence_downweighted: number;
}

/**
 * Force a full JSC collection now (no-op off Bun). One in-memory PGLite brain
 * pins ~1 GB of WebAssembly memory that JSC counts as "extra memory", which
 * inflates its heap-growth trigger to 2-3 GB: a 240-page import or a few
 * hundred hybridSearch calls then pile up 1-1.5 GB of pure garbage between
 * collections, and the eventual one-shot sweep decommits tens of thousands
 * of 16 KB heap blocks (each its own VMA). Three cat13 e2e files in one
 * `bun test` process crossed the kernel's vm.max_map_count (65,530) and the
 * process spun in the allocator. Pacing the GC at the allocation sites keeps
 * the live floor (~1 GB) as the steady state instead of the peak. Exported so
 * runners that drive the engine directly (bypassing query()) can pace their
 * probe loops the same way.
 */
export function gcNow(): void {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') Bun.gc(true);
}

/** Import-loop GC cadence: every N pages (~0.5 MB JSC-visible + several MB native garbage per page). */
const GC_EVERY_PAGES = 40;
/** Query-loop GC cadence: every N hybridSearch calls (~5 MB garbage per call at innerLimit 60). */
const GC_EVERY_QUERIES = 25;

interface InlineState {
  engine: enginePackage.PGLiteEngine;
  /** Set when the brain came from openScratchEvalEngine; close() also drops the scratch store. */
  scratch?: ScratchEvalEngine;
  product: ProductModules;
  resolvedConfig: Record<string, string>;
  observed: InlineObservedStats;
}

export class GbrainInlineAdapter implements Adapter {
  readonly name: string;
  private opts: Required<Pick<GbrainInlineOptions, 'topK'>> & GbrainInlineOptions;

  constructor(opts: GbrainInlineOptions, name = 'gbrain') {
    this.name = name;
    this.opts = { extract: true, ...opts };
  }

  async init(rawPages: Page[], _config: AdapterConfig): Promise<BrainState> {
    // v0.40+ requires the gateway configured before any embed call —
    // Imports embed inline; assertEmbedded turns a deferred embedding into a throw.
    const product = await loadProduct(this.opts.productPackage ?? 'gbrain', this.opts.productRoot);
    const embeddingModel = this.opts.embeddingModel ?? 'openai:text-embedding-3-large';
    const embeddingDimensions = this.opts.embeddingDimensions ?? 1536;
    const baseUrls = localProviderBaseUrls(process.env);
    const allowKeyless = isRetrievalEmbedderOverridden(embeddingModel, embeddingDimensions, process.env);
    product.configureGateway({
      embedding_model: embeddingModel,
      embedding_dimensions: embeddingDimensions,
      env: gatewayEnvForRetrieval(process.env, allowKeyless),
      ...(Object.keys(baseUrls).length > 0 ? { base_urls: baseUrls } : {}),
    });
    if (this.opts.expectStubTransport) assertStubEmbedTransport('init', product.diagnoseEmbedding);

    let scratch: ScratchEvalEngine | undefined;
    let engine: enginePackage.PGLiteEngine;
    if (this.opts.engine) {
      if (this.opts.productPackage === 'gbrain-cues') throw new Error('[gbrain-inline] engine selection supports the gbrain package or a productRoot overlay, not gbrain-cues');
      const gut = this.opts.productRoot !== undefined ? { ...resolveGbrainUnderTest(null), root: this.opts.productRoot } : resolveGbrainUnderTest(null);
      scratch = await openScratchEvalEngine({ gut, kind: this.opts.engine.kind, label: 'gbinline', pgAdminUrl: this.opts.engine.pgAdminUrl });
      // Typed as PGLiteEngine for the existing call sites; every call below is on the shared BrainEngine interface.
      engine = scratch.engine as unknown as enginePackage.PGLiteEngine;
    } else {
      engine = new product.PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }

    try {
      const resolvedConfig: Record<string, string> = {};
      for (const [key, value] of Object.entries(this.opts.searchConfig ?? {})) {
        await engine.setConfig(key, value);
        resolvedConfig[key] = value;
      }

      const origLog = console.log;
      const origErr = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        let imported = 0;
        for (const p of rawPages) {
          const fm: string[] = [
            `---`,
            `type: ${p.type}`,
            `title: ${JSON.stringify(p.title)}`,
            `---`,
            '',
            `# ${p.title}`,
            '',
            p.compiled_truth,
          ];
          if (p.timeline && p.timeline.trim().length > 0) {
            fm.push('', '## Timeline', '', p.timeline);
          }
          if (this.opts.embed === false) await product.importFromContent(engine, p.slug, fm.join('\n'), { noEmbed: true });
          else assertEmbedded(await product.importFromContent(engine, p.slug, fm.join('\n')), p.slug);
          imported += 1;
          if (imported % GC_EVERY_PAGES === 0) gcNow();
        }
        gcNow();
        if (this.opts.extract !== false) {
          await product.runExtract(engine, ['links', '--source', 'db']);
          await product.runExtract(engine, ['timeline', '--source', 'db']);
          gcNow();
        }
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
      return {
        engine,
        ...(scratch ? { scratch } : {}),
        product,
        resolvedConfig,
        observed: { queries: 0, rerank_scored_queries: 0, keyword_arm_confidence_stamped: 0, keyword_arm_confidence_downweighted: 0 },
      } satisfies InlineState;
    } catch (err) {
      // A failed import or extract must not leave a scratch database or store behind.
      await scratch?.close();
      throw err;
    }
  }

  async query(q: PublicQuery, state: BrainState): Promise<RankedDoc[]> {
    const { engine, product, observed, resolvedConfig } = state as InlineState;
    if (this.opts.expectStubTransport && observed.queries === 0) assertStubEmbedTransport('query', product.diagnoseEmbedding);
    let meta: HybridSearchMeta | undefined;
    let relationalMeta: unknown;
    let chunkResults: SearchResult[] = [];
    let error: unknown;
    try {
      chunkResults = await product.hybridSearch(engine, q.text, {
        limit: this.opts.topK * 6, onMeta: m => { meta = m; },
        onRelationalMeta: m => { relationalMeta = m; },
      });
    } catch (err) {
      error = err;
      throw err;
    } finally {
      recordSearchObservation(observed, searchObservation({
        query: q.text, queryId: q.id, results: chunkResults, meta, relationalMeta, error,
        expectedReranker: resolvedConfig['search.reranker.enabled'] === undefined ? undefined : resolvedConfig['search.reranker.enabled'] === 'true',
        expectedExpansion: resolvedConfig['search.expansion'] === undefined ? undefined : resolvedConfig['search.expansion'] === 'true',
      }));
      if (observed.queries % GC_EVERY_QUERIES === 0) gcNow();
    }
    return pagesInResultOrder(chunkResults, this.opts.topK);
  }

  /** The setConfig entries this run actually applied — put these in the receipt. */
  resolvedConfig(state: BrainState): Record<string, string> {
    return (state as InlineState).resolvedConfig;
  }

  /** Query-time observations (rerank_score presence, keyword_arm_confidence counts) — the fail-closed checks for pinned cells. */
  observedStats(state: BrainState): InlineObservedStats {
    return { ...(state as InlineState).observed };
  }

  /** The live engine behind a BrainState — for calibration scripts that need the raw arms on the same brain. */
  engineOf(state: BrainState): enginePackage.PGLiteEngine {
    return (state as InlineState).engine;
  }

  async teardown(state: BrainState): Promise<void> {
    const { engine, scratch } = state as InlineState;
    if (scratch) await scratch.close();
    else await engine.disconnect();
    // PGlite finalizes its close one microtask after disconnect() resolves;
    // only then is the ~1 GB WebAssembly.Memory unreachable. Yield one
    // event-loop turn, then collect, so the memory is returned BEFORE the
    // next test/file builds its brain instead of two brains overlapping.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    gcNow();
  }
}

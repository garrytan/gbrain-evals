/**
 * Real gbrain v0.60.829.0 in-memory PGLite store wrapper for Write-Path Hygiene.
 *
 * Exercises gbrain's real PGLiteEngine and operationsByName handlers (put_page, edit_page,
 * get_page, list_pages, remember, forget, recall, search) in isolated keyless mode with
 * zero outbound network calls or embeddings.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway } from 'gbrain/ai/gateway';
import { operationsByName, type OperationContext } from 'gbrain/operations';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import { VERSION as GBRAIN_PACKAGE_VERSION } from 'gbrain/version';
import type { RetrievalEvidence, RetrievedChunk, RetrievedFact, StoreTelemetry } from './types.ts';

export const GBRAIN_VERSION = GBRAIN_PACKAGE_VERSION;

const KEYLESS_ENV_STRIP = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'PARTICLE_API_KEY',
  'OPENROUTER_API_KEY',
  'VOYAGE_API_KEY',
  'EXA_API_KEY',
] as const;

let sharedKeylessHome: string | null = null;
let gatewayConfigured = false;

function ensureKeylessGbrainIsolation(): void {
  if (!sharedKeylessHome) {
    sharedKeylessHome = mkdtempSync(join(tmpdir(), 'write-hygiene-gbrain-home-'));
    process.on('exit', () => {
      if (sharedKeylessHome) {
        try {
          rmSync(sharedKeylessHome, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      }
    });
  }
  if (!process.env.GBRAIN_HOME) {
    process.env.GBRAIN_HOME = sharedKeylessHome;
  }
  if (!gatewayConfigured) {
    const sanitizedEnv: Record<string, string | undefined> = { ...process.env };
    for (const k of KEYLESS_ENV_STRIP) {
      sanitizedEnv[k] = '';
    }
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
      env: sanitizedEnv,
    });
    gatewayConfigured = true;
  }
}

export interface PageEditSpec {
  old_text: string;
  new_text: string;
}

export interface PageReadResult {
  exists: boolean;
  slug: string;
  revision: string | null;
  content: string;
}

export interface RememberResult {
  factId: string;
  status: string;
}

export interface OpenBrainOptions {
  /** Reuse a pre-initialized PGLiteEngine with strict per-run source_id isolation. */
  sharedEngine?: PGLiteEngine;
  /** Isolated gbrain source_id (defaults to 'default'). */
  sourceId?: string;
}

export interface WriteHygieneBrain {
  readonly gbrainVersion: string;
  readonly sourceId: string;
  putPage(
    slug: string,
    content: string,
    opts?: { countAsAgentWrite?: boolean; reason?: string; expectedRevision?: string; upsert?: boolean },
  ): Promise<{ slug: string; revision: string }>;
  editPage(
    slug: string,
    expectedRevision: string,
    edits: PageEditSpec[],
    opts?: { countAsAgentWrite?: boolean },
  ): Promise<{ slug: string; revision: string }>;
  getPage(slug: string): Promise<PageReadResult>;
  listPages(limit?: number): Promise<Array<{ slug: string; title: string }>>;
  remember(params: { fact: string; entity: string; provenance: string; replaces?: string }): Promise<RememberResult>;
  forget(factId: string, reason?: string): Promise<{ id: string; expired: boolean }>;
  recall(params: { entity?: string; query?: string; limit?: number }): Promise<{ facts: RetrievedFact[]; chunks: RetrievedChunk[] }>;
  search(query: string, opts?: { limit?: number; snippetChars?: number }): Promise<RetrievedChunk[]>;
  retrieveForQuiz(entitySlug: string, question: string, opts?: { searchLimit?: number; recallLimit?: number }): Promise<RetrievalEvidence>;
  markSessionBoundary(hadAgentWrite: boolean): void;
  snapshotTelemetry(): Promise<StoreTelemetry>;
  close(): Promise<void>;
}

/** Estimate tokens consistently with gbrain's ~4 UTF-8 bytes per token budget heuristic. */
export function estimateTextTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

/** Boot one real in-memory gbrain PGLite engine that can host multiple source_id-isolated runs. */
export async function createSharedPgliteEngine(): Promise<PGLiteEngine> {
  ensureKeylessGbrainIsolation();
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return engine;
}

export async function openWriteHygieneBrain(opts: OpenBrainOptions = {}): Promise<WriteHygieneBrain> {
  ensureKeylessGbrainIsolation();

  const ownsEngine = !opts.sharedEngine;
  const engine = opts.sharedEngine ?? (await createSharedPgliteEngine());
  const sourceId = opts.sourceId ?? 'default';

  if (sourceId !== 'default') {
    await engine.executeRaw(
      'INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
      [sourceId],
    );
  }

  const ctx = {
    engine,
    config: { engine: 'pglite' },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    dryRun: false,
    remote: false,
    sourceId,
    deferEmbeds: true,
  } as unknown as OperationContext;

  const counters = {
    putPageCalls: 0,
    editPageCalls: 0,
    rememberCalls: 0,
    forgetCalls: 0,
    getPageCalls: 0,
    searchCalls: 0,
    recallCalls: 0,
    sessionsWithWriteCalls: 0,
    totalSessions: 0,
  };

  const putOp = operationsByName['put_page']!;
  const editOp = operationsByName['edit_page']!;
  const getOp = operationsByName['get_page']!;
  const listOp = operationsByName['list_pages']!;
  const rememberOp = operationsByName['remember']!;
  const forgetOp = operationsByName['forget']!;
  const recallOp = operationsByName['recall']!;
  const searchOp = operationsByName['search']!;

  const brain: WriteHygieneBrain = {
    gbrainVersion: GBRAIN_VERSION,
    sourceId,

    async putPage(slug, content, putOpts = {}) {
      if (putOpts.countAsAgentWrite !== false) counters.putPageCalls += 1;
      let expectedRevision = putOpts.expectedRevision;
      if (!expectedRevision && putOpts.upsert) {
        try {
          const existing = (await getOp.handler(ctx, { slug, include_content: false })) as { revision?: string };
          if (typeof existing.revision === 'string' && existing.revision) {
            expectedRevision = existing.revision;
          }
        } catch (err) {
          const code = (err as { code?: string })?.code;
          const msg = err instanceof Error ? err.message : String(err);
          if (!(code === 'page_not_found' || code === 'not_found' || /not found/i.test(msg))) {
            throw err;
          }
          // Page does not exist yet; create fresh.
        }
      }
      const out = (await putOp.handler(ctx, {
        slug,
        content,
        ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
        ...(putOpts.reason ? { reason: putOpts.reason } : {}),
      })) as { slug?: string; revision?: string };
      return {
        slug: String(out.slug ?? slug),
        revision: String(out.revision ?? ''),
      };
    },

    async editPage(slug, expectedRevision, edits, editOpts = {}) {
      if (editOpts.countAsAgentWrite !== false) counters.editPageCalls += 1;
      const out = (await editOp.handler(ctx, {
        slug,
        expected_revision: expectedRevision,
        edits,
      })) as { slug?: string; revision?: string };
      return {
        slug: String(out.slug ?? slug),
        revision: String(out.revision ?? ''),
      };
    },

    async getPage(slug) {
      counters.getPageCalls += 1;
      try {
        const out = (await getOp.handler(ctx, {
          slug,
          include_content: true,
        })) as {
          slug?: string;
          revision?: string;
          content?: string;
          compiled_truth?: string;
          body?: string;
        };
        const content =
          typeof out.content === 'string'
            ? out.content
            : typeof out.body === 'string'
              ? out.body
              : typeof out.compiled_truth === 'string'
                ? out.compiled_truth
                : '';
        return {
          exists: true,
          slug: String(out.slug ?? slug),
          revision: typeof out.revision === 'string' ? out.revision : null,
          content,
        };
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : String(err);
        if (code === 'page_not_found' || code === 'not_found' || /not found/i.test(msg)) {
          return { exists: false, slug, revision: null, content: '' };
        }
        throw err;
      }
    },

    async listPages(limit = 200) {
      const out = (await listOp.handler(ctx, { limit, source_id: sourceId })) as Array<{ slug?: string; title?: string }>;
      return (Array.isArray(out) ? out : []).map(r => ({
        slug: String(r.slug ?? ''),
        title: String(r.title ?? ''),
      }));
    },

    async remember(params) {
      counters.rememberCalls += 1;
      const out = (await rememberOp.handler(ctx, {
        fact: params.fact,
        entity: params.entity,
        provenance: params.provenance,
        ...(params.replaces ? { replaces: params.replaces } : {}),
      })) as { id?: string; fact_id?: string; status?: string };
      return {
        factId: String(out.fact_id ?? out.id ?? ''),
        status: String(out.status ?? 'inserted'),
      };
    },

    async forget(factId, reason = 'superseded') {
      counters.forgetCalls += 1;
      const out = (await forgetOp.handler(ctx, {
        fact_id: factId,
        reason,
      })) as { id?: string; expired?: boolean };
      return {
        id: String(out.id ?? factId),
        expired: Boolean(out.expired),
      };
    },

    async recall(params) {
      counters.recallCalls += 1;
      const out = (await recallOp.handler(ctx, {
        ...(params.entity ? { entity: params.entity } : {}),
        ...(params.query ? { query: params.query } : {}),
        source_id: sourceId,
        limit: params.limit ?? 20,
      })) as {
        facts?: Array<{ fact_id?: string; id?: string | number; fact?: string; entity_slug?: string | null; provenance?: string | null }>;
        results?: Array<{ slug?: string; title?: string; chunk?: string; chunk_text?: string; score?: number }>;
      };
      const facts: RetrievedFact[] = (out.facts ?? []).map(f => ({
        factId: String(f.fact_id ?? f.id ?? ''),
        fact: String(f.fact ?? ''),
        entitySlug: f.entity_slug ?? null,
        provenance: f.provenance ?? null,
      }));
      const chunks: RetrievedChunk[] = (out.results ?? []).map(r => ({
        slug: String(r.slug ?? ''),
        title: String(r.title ?? ''),
        text: String(r.chunk ?? r.chunk_text ?? ''),
        score: typeof r.score === 'number' ? r.score : 0,
      }));
      return { facts, chunks };
    },

    async search(query, searchOpts = {}) {
      counters.searchCalls += 1;
      const out = (await searchOp.handler(ctx, {
        query,
        match: 'keyword',
        source_id: sourceId,
        limit: searchOpts.limit ?? 6,
        snippet_chars: searchOpts.snippetChars ?? 1600,
      })) as Array<{ slug?: string; title?: string; chunk_text?: string; chunk?: string; score?: number }>;
      return (Array.isArray(out) ? out : []).map(r => ({
        slug: String(r.slug ?? ''),
        title: String(r.title ?? ''),
        text: String(r.chunk_text ?? r.chunk ?? ''),
        score: typeof r.score === 'number' ? r.score : 0,
      }));
    },

    async retrieveForQuiz(entitySlug, question, retOpts = {}) {
      const recalled = await brain.recall({
        entity: entitySlug,
        query: question,
        limit: retOpts.recallLimit ?? 25,
      });
      const searched = await brain.search(question, {
        limit: retOpts.searchLimit ?? 6,
        snippetChars: 1600,
      });

      const maxChunks = retOpts.searchLimit ?? 6;
      const seenChunkKeys = new Set<string>();
      const chunks: RetrievedChunk[] = [];
      for (const c of [...searched, ...recalled.chunks]) {
        if (chunks.length >= maxChunks) break;
        const key = `${c.slug}::${c.text.slice(0, 120)}`;
        if (seenChunkKeys.has(key)) continue;
        seenChunkKeys.add(key);
        chunks.push(c);
      }

      const parts: string[] = [];
      if (recalled.facts.length > 0) {
        parts.push('ACTIVE FACTS:');
        for (const f of recalled.facts) {
          parts.push(`- [${f.factId}] ${f.fact}`);
        }
      }
      if (chunks.length > 0) {
        parts.push('SEARCH RESULTS:');
        for (const c of chunks) {
          parts.push(`[${c.slug}] ${c.text}`);
        }
      }
      const combinedText = parts.join('\n');
      return {
        facts: recalled.facts,
        chunks,
        combinedText,
        retrievedTokens: estimateTextTokens(combinedText),
      };
    },

    markSessionBoundary(hadAgentWrite: boolean) {
      counters.totalSessions += 1;
      if (hadAgentWrite) counters.sessionsWithWriteCalls += 1;
    },

    async snapshotTelemetry() {
      const pageRows = (await engine.executeRaw(
        `SELECT count(*)::int AS cnt, COALESCE(sum(octet_length(coalesce(compiled_truth,'') || coalesce(timeline,'') || coalesce(title,''))), 0)::int AS bytes FROM pages WHERE deleted_at IS NULL AND source_id = $1`,
        [sourceId],
      )) as Array<{ cnt: number; bytes: number }>;
      const factRows = (await engine.executeRaw(
        `SELECT count(*) FILTER (WHERE expired_at IS NULL)::int AS active_cnt, count(*) FILTER (WHERE expired_at IS NOT NULL)::int AS expired_cnt, COALESCE(sum(octet_length(fact)) FILTER (WHERE expired_at IS NULL), 0)::int AS active_bytes FROM facts WHERE source_id = $1`,
        [sourceId],
      )) as Array<{ active_cnt: number; expired_cnt: number; active_bytes: number }>;

      return {
        ...counters,
        totalPages: Number(pageRows[0]?.cnt ?? 0),
        totalPageBytes: Number(pageRows[0]?.bytes ?? 0),
        activeFacts: Number(factRows[0]?.active_cnt ?? 0),
        expiredFacts: Number(factRows[0]?.expired_cnt ?? 0),
        totalActiveFactBytes: Number(factRows[0]?.active_bytes ?? 0),
      };
    },

    async close() {
      if (ownsEngine) {
        await engine.disconnect();
      }
    },
  };
  return brain;
}

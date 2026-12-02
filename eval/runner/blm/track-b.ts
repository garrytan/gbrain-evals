/**
 * Track B shipped gbrain product arms for bitter-lesson-memory (Plan v5 Section 4.4):
 *   - gbrain-raw: GbrainAgentSystem with f6: false, tools:
 *       ['query', 'search', 'get_page', 'list_pages', 'entity']
 *   - gbrain-f6:  GbrainAgentSystem with f6: true, pinned BLM_F6_POSTURE
 *       ('facts.default_visibility': 'world', 'facts.extraction_model': 'anthropic:claude-haiku-5-5'),
 *       tools: ['query', 'search', 'get_page', 'list_pages', 'entity', 'recall', 'find_conflicts', 'entity_timeline'],
 *       explicit bare-slug prompt guidance for unbacked entities, entity-views found:false logging,
 *       and population-receipt.json (scrubbed of cap_usd / spent_usd for R79 public hygiene).
 *   - S7 Stale-View Lag two-stage PGLite mkdtempSync clone protocol (buildS7StaleCloneBrain):
 *       Stage 1 builds the T_early (first 80% of sessions) F6 brain on disk (NEVER :memory:),
 *       Stage 2 cpSync-clones the directory, imports the remaining 20% late sessions, and runs
 *       ONLY safe-chunks + embeddings (ZERO F6 extraction) so fresh pages are searchable under
 *       requireSafeChunks while F6 facts stay frozen at T_early.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectiveMaxOutputTokens, type ScriptedModel } from '../cat40/loop.ts';
import { importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { hashEmbed } from '../memory-qa/run-systems.ts';
import { FILE_AGENT_EFFORT, type AgentAnswer, type AnswerOptions } from '../systems/file-agent.ts';
import { BLM_F6_POSTURE, GbrainAgentSystem } from '../systems/gbrain-agent.ts';
import type { PublicQuestion, SessionInput } from '../systems/types.ts';
import { blmSessionSlug, canonicalStreamSha256, renderBlmGbrainPage, verifyGbrainRoundTrip, type RoundTripVerification } from './codec.ts';
import { createMeteredArm } from './evidence-meter.ts';
import {
  BLM_DEFAULT_MAX_TURNS,
  BLM_MAX_EVIDENCE_TOKENS,
  BLM_SUBMIT_TOOL,
  parseBlmSubmission,
  type BlmCanonicalSession,
  type BlmQuestion,
  type BlmWorld,
} from './types.ts';

export const BLM_GBRAIN_RAW_TOOLS = ['query', 'search', 'get_page', 'list_pages', 'entity'] as const;
export const BLM_GBRAIN_F6_TOOLS = [
  'query',
  'search',
  'get_page',
  'list_pages',
  'entity',
  'recall',
  'find_conflicts',
  'entity_timeline',
] as const;

export function blmGbrainSystemPrompt(f6: boolean, evidenceCapTokens = BLM_MAX_EVIDENCE_TOKENS): string {
  const base = [
    'You answer factual questions about a multi-channel archive of past work conversations (chat, email, meetings, and tickets) stored as gbrain conversation pages under chat/<session_id>.',
    'When finished, call submit_answer exactly once with canonical_value, abstained, answer_prose, and cited_sessions (session IDs or chat/<session_id> slugs).',
    'If the archive genuinely does not contain the answer, set abstained=true and canonical_value=null. Never guess or invent facts.',
    `Evidence budget: you may inspect at most ${evidenceCapTokens.toLocaleString('en-US')} normalized content tokens across all tool calls.`,
  ];
  if (!f6) {
    return [
      ...base,
      'Available tools: query, search, get_page, list_pages, and entity.',
    ].join(' ');
  }
  return [
    ...base,
    'Available tools: query, search, get_page, list_pages, entity, recall, find_conflicts, and entity_timeline.',
    'For entities without dedicated pages, pass the bare lowercase slug (for example "nadia-okafor" or "harbor-freightway", not "people/nadia-okafor") when calling entity, find_conflicts, or entity_timeline.',
  ].join(' ');
}

export interface EntityViewMissEvent {
  question_id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface PopulationReceipt {
  schema_version: 'blm-population-receipt/v5';
  world_id: string;
  arm: 'gbrain-raw' | 'gbrain-f6' | 'gbrain-f6-s7-stale';
  stream_sha256: string;
  f6_enabled: boolean;
  f6_posture: Record<string, string> | null;
  sessions_ingested: number;
  early_sessions: number;
  late_sessions: number;
  segment_verification: {
    checked: boolean;
    ok: boolean;
    total_turns: number;
    eligible_turns: number;
    dropped_turns: number;
    dropped_turn_share: number;
  };
  f6_totals: Record<string, unknown> | null;
  entity_view_misses: EntityViewMissEvent[];
}

/** Strips dollar cap/spend fields from an F6 build record before public persistence (R79). */
export function scrubF6BuildRecord(raw: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'cap_usd' || k === 'spent_usd' || k === 'extract_cap_usd') continue;
    out[k] = v;
  }
  return out;
}

function toSessionInput(s: BlmCanonicalSession): SessionInput {
  return {
    source_id: s.session_id,
    turns: s.turns.map(t => ({
      role: 'user' as const,
      speaker: t.speaker,
      content: t.text,
    })),
  };
}

export interface TrackBSystemHandle {
  arm: 'gbrain-raw' | 'gbrain-f6';
  system: GbrainAgentSystem;
  world_id: string;
  stream_sha256: string;
  entityViewMisses: EntityViewMissEvent[];
  populationReceipt: PopulationReceipt;
  answerQuestion: (q: BlmQuestion, opts: {
    reader: string;
    replicate?: number;
    effort?: string;
    scripted?: ScriptedModel;
    fetchImpl?: typeof fetch;
  }) => Promise<AgentAnswer>;
  close: () => Promise<void>;
}

export interface BuildTrackBOptions {
  arm: 'gbrain-raw' | 'gbrain-f6';
  world: BlmWorld;
  workDir?: string;
  embed?: 'hash' | 'real';
  gbrain?: GbrainUnderTest;
  providerProxy?: string | null;
  extractCapUsd?: number;
  extractor?: (input: unknown) => Promise<unknown[]>;
  evidenceCapTokens?: number;
  maxTurns?: number;
  verifyRoundTripSample?: number;
  populationReceiptPath?: string;
}

/**
 * Ingests a canonical BLM world into Track B (gbrain-raw or gbrain-f6) through GbrainAgentSystem,
 * using the verified canonical dual-store page codec and pinned BLM_F6_POSTURE.
 */
export async function buildTrackBSystem(opts: BuildTrackBOptions): Promise<TrackBSystemHandle> {
  const f6 = opts.arm === 'gbrain-f6';
  const evidenceCap = opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS;
  const workDir = opts.workDir ?? mkdtempSync(join(tmpdir(), `blm-${opts.arm}-${opts.world.world_id}-`));
  const sessionById = new Map(opts.world.sessions.map(s => [s.session_id, s]));
  const streamSha = canonicalStreamSha256(opts.world.sessions);
  const entityViewMisses: EntityViewMissEvent[] = [];

  let activeScripted: ScriptedModel | undefined;
  let activeFetch: typeof fetch | undefined;
  let activeQuestionId = '';

  const system = new GbrainAgentSystem({
    workDir,
    embed: opts.embed ?? 'hash',
    gbrain: opts.gbrain,
    providerProxy: opts.providerProxy,
    f6,
    f6Posture: f6 ? BLM_F6_POSTURE : undefined,
    extractCapUsd: f6 ? (opts.extractCapUsd ?? 1) : undefined,
    extractor: opts.extractor,
    tools: f6 ? BLM_GBRAIN_F6_TOOLS : BLM_GBRAIN_RAW_TOOLS,
    systemPrompt: blmGbrainSystemPrompt(f6, evidenceCap),
    maxTurns: opts.maxTurns ?? BLM_DEFAULT_MAX_TURNS,
    renderPage: (s, _eventTime) => {
      const canonical = sessionById.get(s.source_id);
      if (!canonical) throw new Error(`unknown BLM session ${s.source_id}`);
      return renderBlmGbrainPage(canonical);
    },
    submitTool: BLM_SUBMIT_TOOL,
    structuredResult: run => parseBlmSubmission(run.final as Record<string, unknown> | undefined),
    wrapUpTurn: true,
    promptCachePrefix: `blm:${opts.world.world_id}:${opts.arm}:${streamSha.slice(0, 16)}`,
    scripted: () => activeScripted!,
    fetchImpl: ((input: any, init?: any) => (activeFetch ?? globalThis.fetch)(input, init)) as typeof fetch,
    wrapArm: (baseArm, slugs) => {
      const metered = createMeteredArm(baseArm, {
        capTokens: evidenceCap,
        slugToSession: slugs,
        onEntityViewMiss: (tool, args) => {
          entityViewMisses.push({ question_id: activeQuestionId, tool, args });
        },
      });
      return {
        arm: metered.arm,
        deliveryTrace: () => [...metered.trace],
        onToolEvent: metered.onToolEvent,
      };
    },
  });

  await system.reset(opts.world.world_id);
  for (const s of opts.world.sessions) {
    await system.ingestSession(opts.world.world_id, toSessionInput(s), s.turns[0]?.ts ?? `${s.date}T00:00:00Z`);
  }
  const finish = await system.finishIngest(opts.world.world_id);

  // Optional lossless round-trip + segment-eligibility verification on sampled sessions.
  const sampleCount = opts.verifyRoundTripSample ?? 0;
  let rt: RoundTripVerification | null = null;
  if (sampleCount > 0) {
    const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
    const [parseMod, winMod, dispMod, srvMod] = await Promise.all([
      importGbrain<any>(gut, 'src/core/conversation-parser/parse.ts'),
      importGbrain<any>(gut, 'src/core/facts/conversation-windows.ts'),
      importGbrain<any>(gut, 'src/mcp/dispatch.ts'),
      importGbrain<any>(gut, 'src/mcp/server.ts'),
    ]);
    const engine = await (system as any).brain(opts.world.world_id);
    const sampleSessions = opts.world.sessions.slice(0, Math.min(sampleCount, opts.world.sessions.length));
    rt = await verifyGbrainRoundTrip({
      engine,
      parseConversation: parseMod.parseConversation,
      splitIntoSegments: winMod.splitIntoSegments,
      dispatchToolCall: dispMod.dispatchToolCall,
      dispatchOpts: {
        remote: true,
        admissionOrigin: 'interactive',
        transport: 'stdio',
        inboundFrameBytes: srvMod.MCP_STDIO_MAX_MESSAGE_BYTES,
        takesHoldersAllowList: ['world'],
        sourceId: 'default',
        surface: 'full',
        allowedOps: new Set(['get_page']),
        config: { engine: 'pglite', database_path: join(workDir, opts.world.world_id, 'brain.pglite') },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
      sessions: sampleSessions,
    });
  }

  const f6BuildRaw = (finish.raw as Record<string, unknown> | undefined)?.f6_build as Record<string, unknown> | undefined;
  const populationReceipt: PopulationReceipt = {
    schema_version: 'blm-population-receipt/v5',
    world_id: opts.world.world_id,
    arm: opts.arm,
    stream_sha256: streamSha,
    f6_enabled: f6,
    f6_posture: f6 ? { ...BLM_F6_POSTURE } : null,
    sessions_ingested: opts.world.sessions.length,
    early_sessions: opts.world.sessions.filter(s => s.phase === 'early').length,
    late_sessions: opts.world.sessions.filter(s => s.phase === 'late').length,
    segment_verification: {
      checked: rt !== null,
      ok: rt ? rt.ok : true,
      total_turns: rt?.total_turns ?? 0,
      eligible_turns: rt?.eligible_turns ?? 0,
      dropped_turns: rt?.dropped_turns ?? 0,
      dropped_turn_share: rt?.dropped_turn_share ?? 0,
    },
    f6_totals: scrubF6BuildRecord(f6BuildRaw),
    entity_view_misses: entityViewMisses,
  };
  if (opts.populationReceiptPath) {
    writeFileSync(opts.populationReceiptPath, JSON.stringify(populationReceipt, null, 2) + '\n');
  }

  return {
    arm: opts.arm,
    system,
    world_id: opts.world.world_id,
    stream_sha256: streamSha,
    entityViewMisses,
    populationReceipt,
    answerQuestion: async (q, aOpts) => {
      activeQuestionId = q.question_id;
      activeScripted = aOpts.scripted;
      activeFetch = aOpts.fetchImpl;
      const pubQ: PublicQuestion = { text: q.prompt, query_time: q.query_time };
      const ansOpts: AnswerOptions = {
        reader: aOpts.reader,
        replicate: aOpts.replicate ?? 0,
        answer_id: `${q.question_id}:${opts.arm}:${aOpts.reader}`,
      };
      const bareModel = aOpts.reader.includes(':') ? aOpts.reader.slice(aOpts.reader.indexOf(':') + 1) : aOpts.reader;
      // Note: GbrainAgentSystem passes opts.scripted only when defined; keep live path clean when scripted omitted.
      const prevOpts = (system as any).opts;
      const savedScripted = prevOpts.scripted;
      const savedMaxOut = prevOpts.maxOutputTokens;
      const savedEffort = prevOpts.effort;
      prevOpts.scripted = aOpts.scripted ? () => aOpts.scripted! : undefined;
      prevOpts.maxOutputTokens = aOpts.scripted ? undefined : effectiveMaxOutputTokens(bareModel);
      prevOpts.effort = aOpts.effort ?? FILE_AGENT_EFFORT;
      try {
        return await system.answer(opts.world.world_id, pubQ, ansOpts);
      } finally {
        prevOpts.scripted = savedScripted;
        prevOpts.maxOutputTokens = savedMaxOut;
        prevOpts.effort = savedEffort;
      }
    },
    close: async () => {
      await system.close();
      if (!opts.workDir && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

export interface S7StaleCloneResult {
  early_dir: string;
  stale_clone_dir: string;
  early_session_count: number;
  late_session_count: number;
  early_facts_count: number;
  stale_facts_count: number;
  late_pages_searchable: boolean;
  late_facts_extracted: number;
  cleanup: () => void;
}

/**
 * Two-stage PGLite mkdtempSync clone protocol for S7 Stale-View Lag (Plan v5 Section 4.4):
 *   1. Stage 1: build T_early (first 80% of sessions) with F6 extraction + safe-chunks in a
 *      fresh mkdtempSync directory (NEVER :memory:), then disconnect.
 *   2. Stage 2: filesystem-clone the PGLite directory into a second fresh mkdtempSync dir,
 *      import the remaining 20% (phase='late') sessions via importFromContent, and run ONLY
 *      safe-chunks repair + embeddings (ZERO F6 extraction), proving fresh pages are searchable
 *      while F6 facts stay strictly frozen at T_early.
 */
export async function buildS7StaleCloneBrain(opts: {
  world: BlmWorld;
  gbrain?: GbrainUnderTest;
  embed?: 'hash' | 'real';
  extractor?: (input: unknown) => Promise<unknown[]>;
}): Promise<S7StaleCloneResult> {
  const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
  const [defaults, gateway, pg, imp, extractMod, repairCore, safeChunks, disp, srv] = await Promise.all([
    importGbrain<any>(gut, 'src/core/ai/defaults.ts'),
    importGbrain<any>(gut, 'src/core/ai/gateway.ts'),
    importGbrain<any>(gut, 'src/core/pglite-engine.ts'),
    importGbrain<any>(gut, 'src/core/import-file.ts'),
    importGbrain<any>(gut, 'src/commands/extract-conversation-facts.ts'),
    importGbrain<any>(gut, 'src/core/repair/core.ts'),
    importGbrain<any>(gut, 'src/core/repair/safe-chunks.ts'),
    importGbrain<any>(gut, 'src/mcp/dispatch.ts'),
    importGbrain<any>(gut, 'src/mcp/server.ts'),
  ]);

  const hash = (opts.embed ?? 'hash') === 'hash';
  gateway.__setEmbedTransportForTests(hash
    ? async (p: { values: string[] }) => ({
      embeddings: p.values.map(v => hashEmbed(v, defaults.DEFAULT_EMBEDDING_DIMENSIONS)),
      values: p.values,
      warnings: [],
      usage: { tokens: 0 },
    })
    : null);
  const keyEnv = `${String(defaults.DEFAULT_EMBEDDING_MODEL).split(':')[0]!.toUpperCase()}_API_KEY`;
  gateway.configureGateway({
    embedding_model: defaults.DEFAULT_EMBEDDING_MODEL,
    embedding_dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS,
    env: hash ? { [keyEnv]: 'hash-embed-transport-no-provider-call' } : process.env,
  });

  const earlyDir = mkdtempSync(join(tmpdir(), `blm-s7-early-${opts.world.world_id}-`));
  const staleDir = mkdtempSync(join(tmpdir(), `blm-s7-stale-${opts.world.world_id}-`));
  const earlyDb = join(earlyDir, 'brain.pglite');
  const staleDb = join(staleDir, 'brain.pglite');
  const earlySessions = opts.world.sessions.filter(s => s.phase === 'early');
  const lateSessions = opts.world.sessions.filter(s => s.phase === 'late');
  const silent = { debug() {}, info() {}, warn() {}, error() {} };

  // Stage 1: Build T_early F6 brain on disk.
  const engine1 = new pg.PGLiteEngine();
  await engine1.connect({ database_path: earlyDb });
  await engine1.initSchema();
  if (hash) await engine1.setConfig('search.reranker.enabled', 'false');
  for (const [k, v] of Object.entries(BLM_F6_POSTURE)) await engine1.setConfig(k, v);
  for (const s of earlySessions) {
    await imp.importFromContent(engine1, blmSessionSlug(s.session_id), renderBlmGbrainPage(s), {});
  }
  await extractMod.runExtractConversationFactsCore(engine1, {
    sourceId: 'default',
    maxCostUsd: 1,
    sleepMs: 0,
    workers: 1,
    ...(opts.extractor ? { extractor: opts.extractor } : {}),
  });
  const scope1 = await repairCore.resolveRepairScope(engine1, 'default');
  const repairCtx1 = { engine: engine1, config: { engine: 'pglite', database_path: earlyDb }, logger: silent };
  await repairCore.runRepair(repairCtx1, safeChunks.safeChunksRepair, scope1, { apply: true, embed: true });
  const [earlyCountRow] = await engine1.executeRaw('SELECT count(*)::int AS n FROM facts WHERE expired_at IS NULL');
  const earlyFactsCount = Number(earlyCountRow?.n ?? 0);
  await engine1.disconnect();

  // Stage 2: Filesystem clone T_early PGLite dir, ingest ONLY late sessions + safe-chunks (ZERO F6 extraction).
  mkdirSync(staleDir, { recursive: true });
  cpSync(earlyDb, staleDb, { recursive: true });

  const engine2 = new pg.PGLiteEngine();
  await engine2.connect({ database_path: staleDb });
  for (const s of lateSessions) {
    await imp.importFromContent(engine2, blmSessionSlug(s.session_id), renderBlmGbrainPage(s), {});
  }
  const scope2 = await repairCore.resolveRepairScope(engine2, 'default');
  const repairCtx2 = { engine: engine2, config: { engine: 'pglite', database_path: staleDb }, logger: silent };
  await repairCore.runRepair(repairCtx2, safeChunks.safeChunksRepair, scope2, { apply: true, embed: true });

  const [staleCountRow] = await engine2.executeRaw('SELECT count(*)::int AS n FROM facts WHERE expired_at IS NULL');
  const staleFactsCount = Number(staleCountRow?.n ?? 0);
  const lateSlugs = lateSessions.map(s => blmSessionSlug(s.session_id));
  const [lateFactRow] = lateSlugs.length
    ? await engine2.executeRaw('SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = ANY($1::text[])', [lateSlugs])
    : [{ n: 0 }];
  const lateFactsExtracted = Number(lateFactRow?.n ?? 0);

  // Verify a late S7 session is searchable through gbrain's remote search tool under requireSafeChunks.
  const s7Q = opts.world.questions.find(q => q.stratum === 'S7');
  const probeQuery = s7Q ? String(s7Q.canonical_answer ?? s7Q.primary_entity ?? 'cold-chain') : (lateSessions[0]?.title ?? 'ops');
  const searchRes = await disp.dispatchToolCall(engine2, 'search', { query: probeQuery, limit: 10 }, {
    remote: true,
    admissionOrigin: 'interactive',
    transport: 'stdio',
    inboundFrameBytes: srv.MCP_STDIO_MAX_MESSAGE_BYTES,
    takesHoldersAllowList: ['world'],
    sourceId: 'default',
    surface: 'full',
    allowedOps: new Set(['search']),
    config: { engine: 'pglite', database_path: staleDb },
    logger: silent,
  });
  const searchText = (searchRes.content ?? []).map((c: any) => String(c.text ?? '')).join('\n');
  const latePagesSearchable = !searchRes.isError && lateSlugs.some(slug => searchText.includes(slug));

  await engine2.disconnect();

  return {
    early_dir: earlyDir,
    stale_clone_dir: staleDir,
    early_session_count: earlySessions.length,
    late_session_count: lateSessions.length,
    early_facts_count: earlyFactsCount,
    stale_facts_count: staleFactsCount,
    late_pages_searchable: latePagesSearchable,
    late_facts_extracted: lateFactsExtracted,
    cleanup: () => {
      rmSync(earlyDir, { recursive: true, force: true });
      rmSync(staleDir, { recursive: true, force: true });
    },
  };
}

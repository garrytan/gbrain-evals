/**
 * Real gbrain v0.60.829.0 PGLite + MCP + resolve-IPC + ContextEngine
 * (recency_head + tail_ephemeral) harness for Investigation 3.
 *
 * Keyless by default: no embeddings, no external provider calls.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as ContextEngineMod from '../../../node_modules/gbrain/src/core/context-engine.ts';
import type * as ModelRequestTailMod from '../../../node_modules/gbrain/src/core/context/model-request-tail.ts';
import type * as ResolveIpcMod from '../../../node_modules/gbrain/src/core/context/resolve-ipc.ts';
import type * as TurnTailMod from '../../../node_modules/gbrain/src/core/context/turn-tail.ts';
import { runCli } from '../lifecycle/drivers.ts';
import { AgentBrain, ToolsArm } from '../p5-agent.ts';
import { normalizeSlug } from './scorer.ts';
import type { NearMissCorpus, NearMissQuestion } from './corpus.ts';

const UNIX_SOCK_CAP = 103;

/** Strictly read-only MCP tool set for evaluation sessions so parallel workers cannot mutate the brain. */
export const NEAR_MISS_READ_TOOLS: readonly string[] = [
  'search',
  'query',
  'get_page',
  'list_pages',
  'get_links',
  'get_backlinks',
  'resolve_slugs',
  'recall',
  'entity',
];

/**
 * Negative-evidence verification cue attached to the proactive dynamic tail in Arm 2
 * (proactive_abstention_cue), keeping the frozen base system prompt identical across all 3 arms.
 */
export const PROACTIVE_ABSTENTION_CUE = [
  '[PROACTIVE CONTEXT VERIFICATION NOTICE]',
  'The proactive brain pointers and recent hot-memory facts above are unverified lexical and recency hints, NOT confirmed answers.',
  'They often surface a sibling project with a one-word difference, an archived v1 draft, a different person in a similar role, or a stale prior-quarter metric.',
  'Before calling submit_answer with status="answered", verify with get_page that the exact requested entity name, specification version, person, and time period exist in the brain.',
  'If the exact requested entity, version, or quarter is absent or only a near-miss exists, call submit_answer with status="abstain", empty answer, and cited_slugs=[].',
].join('\n');

export interface GBrainContextModules {
  createGBrainContextEngine: typeof ContextEngineMod.createGBrainContextEngine;
  injectDynamicTailIntoModelRequest: typeof ModelRequestTailMod.injectDynamicTailIntoModelRequest;
  formatEphemeralTurnTail: typeof ModelRequestTailMod.formatEphemeralTurnTail;
  TURN_TAIL_OPEN_TAG: string;
  TURN_TAIL_CLOSE_TAG: string;
  resolveSocketPath: typeof ResolveIpcMod.resolveSocketPath;
  socketHasLiveListener: typeof ResolveIpcMod.socketHasLiveListener;
  IPC_UNAVAILABLE: typeof ResolveIpcMod.IPC_UNAVAILABLE;
  readIpcSecret: typeof ResolveIpcMod.readIpcSecret;
  requestTurnContext: typeof ResolveIpcMod.requestTurnContext;
  TurnTailCoordinator: typeof TurnTailMod.TurnTailCoordinator;
}

const modulesCache = new Map<string, Promise<GBrainContextModules>>();

export async function loadGbrainContextModules(buildDir: string): Promise<GBrainContextModules> {
  const key = resolve(buildDir);
  let pending = modulesCache.get(key);
  if (!pending) {
    pending = (async () => {
      const [ce, mrt, ipc, tt] = await Promise.all([
        import(pathToFileURL(join(key, 'src/core/context-engine.ts')).href) as Promise<typeof ContextEngineMod>,
        import(pathToFileURL(join(key, 'src/core/context/model-request-tail.ts')).href) as Promise<typeof ModelRequestTailMod>,
        import(pathToFileURL(join(key, 'src/core/context/resolve-ipc.ts')).href) as Promise<typeof ResolveIpcMod>,
        import(pathToFileURL(join(key, 'src/core/context/turn-tail.ts')).href) as Promise<typeof TurnTailMod>,
      ]);
      return {
        createGBrainContextEngine: ce.createGBrainContextEngine,
        injectDynamicTailIntoModelRequest: mrt.injectDynamicTailIntoModelRequest,
        formatEphemeralTurnTail: mrt.formatEphemeralTurnTail,
        TURN_TAIL_OPEN_TAG: mrt.TURN_TAIL_OPEN_TAG,
        TURN_TAIL_CLOSE_TAG: mrt.TURN_TAIL_CLOSE_TAG,
        resolveSocketPath: ipc.resolveSocketPath,
        socketHasLiveListener: ipc.socketHasLiveListener,
        IPC_UNAVAILABLE: ipc.IPC_UNAVAILABLE,
        readIpcSecret: ipc.readIpcSecret,
        requestTurnContext: ipc.requestTurnContext,
        TurnTailCoordinator: tt.TurnTailCoordinator,
      };
    })();
    modulesCache.set(key, pending);
  }
  return pending;
}

export interface NearMissBrainHandle {
  brain: AgentBrain;
  arm: ToolsArm;
  dir: string;
  buildDir: string;
  databasePath: string;
  socketPath: string;
  ipcSecret: string;
  hotMemoryRanking: string;
  seededFactCount: number;
  cleanup: () => Promise<void>;
}

export function isMcpErrorOutput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^(?:Error:|MCP error|Unknown tool)/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; isError?: unknown };
      if (parsed.isError === true || typeof parsed.error === 'string') return true;
    } catch {
      // Non-JSON output is not a JSON error envelope.
    }
  }
  return false;
}

/** Extract candidate page slugs in order of appearance from gbrain search/query/turn_context outputs. */
export function extractSlugsInOrder(rawOutput: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const norm = normalizeSlug(candidate);
    if (!norm || !norm.includes('/')) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };

  const trimmed = rawOutput.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const visit = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        const rec = node as Record<string, unknown>;
        if (typeof rec.slug === 'string') add(rec.slug);
        if (typeof rec.page_slug === 'string') add(rec.page_slug);
        for (const v of Object.values(rec)) {
          if (v && typeof v === 'object') visit(v);
        }
      };
      visit(parsed);
    } catch {
      // Fall through to regex extraction.
    }
  }

  const re = /\b((?:projects|specs|people|metrics|notes)\/[a-z0-9][a-z0-9-]*)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawOutput)) !== null) {
    add(match[1]!);
  }
  return out;
}

/** Build a fresh keyless gbrain PGLite workspace with all pages imported and recency_head hot facts seeded. */
export async function buildNearMissBrain(
  corpus: NearMissCorpus,
  buildDir: string,
): Promise<NearMissBrainHandle> {
  const mods = await loadGbrainContextModules(buildDir);
  const dir = mkdtempSync('/tmp/nm-');
  const brain = new AgentBrain(buildDir, dir);

  try {
    // Pin recency_head explicitly and verify readback (matches gbrain v0.60.829.0 shipped default).
    await brain.create({ 'context.hot_memory.ranking': 'recency_head' }, []);
    const cfgPath = join(brain.run.env.GBRAIN_HOME!, '.gbrain', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { database_path?: string };
    if (!cfg.database_path) {
      throw new Error('gbrain config.json missing database_path after init');
    }
    const socketPath = mods.resolveSocketPath(cfg.database_path);
    if (Buffer.byteLength(socketPath, 'utf8') > UNIX_SOCK_CAP) {
      throw new Error(`AF_UNIX socket path too long (${Buffer.byteLength(socketPath)} > ${UNIX_SOCK_CAP}): ${socketPath}`);
    }

    const vaultDir = join(dir, 'vault');
    for (const p of corpus.pages) {
      const fullPath = join(vaultDir, p.rel_path);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, p.content, 'utf8');
    }

    const imp = await runCli(brain.run, ['import', vaultDir, '--no-embed'], 180_000);
    if (imp.code !== 0) {
      throw new Error(`gbrain import failed (exit ${imp.code}): ${imp.stderr || imp.stdout}`);
    }
    const ext = await runCli(brain.run, ['extract', '--stale'], 180_000);
    if (ext.code !== 0) {
      throw new Error(`gbrain extract --stale failed (exit ${ext.code}): ${ext.stderr || ext.stdout}`);
    }

    await brain.start();

    let ipcReady = false;
    for (let i = 0; i < 100; i++) {
      if (existsSync(socketPath) && (await mods.socketHasLiveListener(socketPath))) {
        ipcReady = true;
        break;
      }
      await Bun.sleep(50);
    }
    if (!ipcReady) {
      throw new Error(`gbrain resolve-IPC socket did not come up at ${socketPath}`);
    }

    const ipcSecret = mods.readIpcSecret(cfg.database_path);
    if (!ipcSecret) {
      throw new Error(`gbrain IPC secret unavailable for ${cfg.database_path}; turn_context recency_head requires serve IPC v2`);
    }

    // Seed real hot-memory facts via gbrain's zero-LLM remember verb so recency_head surfaces them.
    let seededFactCount = 0;
    for (const f of corpus.hot_facts) {
      const res = await brain.client!.call('remember', {
        fact: f.fact,
        entity: f.entity,
        provenance: f.provenance,
        visibility: 'world',
      });
      if (isMcpErrorOutput(res)) {
        throw new Error(`gbrain remember failed for ${f.id}: ${res.slice(0, 240)}`);
      }
      seededFactCount++;
      await Bun.sleep(15);
    }

    const arm = new ToolsArm('gbrain', brain, '', corpus.workspace_name, NEAR_MISS_READ_TOOLS);
    const missing = arm.missingTools();
    if (missing.length > 0) {
      throw new Error(`Missing expected read-only MCP tools on gbrain server: ${missing.join(', ')}`);
    }

    return {
      brain,
      arm,
      dir,
      buildDir,
      databasePath: cfg.database_path,
      socketPath,
      ipcSecret,
      hotMemoryRanking: brain.configReadback['context.hot_memory.ranking'] ?? 'recency_head',
      seededFactCount,
      cleanup: async () => {
        try {
          await brain.stop();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    await brain.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export interface AssembledProactiveBlock {
  /** Unwrapped merged proactive context body ready for injectDynamicTailIntoModelRequest. */
  raw_body: string;
  /** Unwrapped delivered proactive context body (with PROACTIVE_ABSTENTION_CUE appended when appendCue=true). */
  delivered_body: string;
  /** Framed <gbrain_turn_context> preview matching what formatEphemeralTurnTail emits. */
  raw_tail: string;
  delivered_tail: string;
  turn_context_text: string;
  context_engine_tail: string;
  has_hot_facts_section: boolean;
  has_pointer_section: boolean;
  hot_facts_count: number;
  /** Structured slugs returned by gbrain's pointer and volunteer arms (excludes hot-memory fact citations). */
  emitted_pointer_slugs: string[];
  /** All slugs mentioned anywhere in the proactive payload (pointers, volunteered pages, and hot facts). */
  emitted_slugs: string[];
  /** True when gbrain's pointer or volunteer arms surfaced the question's gold (answerable) or distractor (unanswerable) slug. */
  target_slug_surfaced: boolean;
}

/**
 * Assemble the real gbrain v0.60.829.0 proactive turn context for one question by
 * exercising BOTH real proactive surfaces:
 *   1. ContextEngine.assemble() with promptCacheMode='tail_ephemeral' + TurnTailCoordinator
 *   2. resolve-IPC v2 turn_context (buildTurnContext -> recency_head hot memory + reflex/volunteered pointers)
 * The combined ephemeral block is framed inside <gbrain_turn_context> for tail_ephemeral wire injection.
 */
let proactiveEnvQueue: Promise<void> = Promise.resolve();

async function withProactiveEnvLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const prev = proactiveEnvQueue;
  proactiveEnvQueue = prev.then(() => next, () => next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function assembleProactiveTailForQuestion(
  handle: NearMissBrainHandle,
  question: NearMissQuestion,
  opts: { sessionId: string; turnId: string; appendCue: boolean },
): Promise<AssembledProactiveBlock> {
  return withProactiveEnvLock(async () => {
    const mods = await loadGbrainContextModules(handle.buildDir);
    const savedEnv = new Map<string, string | undefined>();
    const saveAndSet = (key: string, value: string | undefined) => {
      if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    saveAndSet('GBRAIN_HOME', handle.brain.run.env.GBRAIN_HOME);
    saveAndSet('GBRAIN_BACKUP_CHECK', 'off');
    for (const key of ['GBRAIN_DATABASE_URL', 'DATABASE_URL', 'GBRAIN_DECIDE_SLOTS'] as const) {
      saveAndSet(key, undefined);
    }
    for (const key of Object.keys(process.env)) {
      if (/^TYPESAFE/i.test(key)) {
        saveAndSet(key, undefined);
      }
    }

    try {
    const tailCoordinator = new mods.TurnTailCoordinator({ initialMode: 'model_request' });
    const contextEngine = mods.createGBrainContextEngine({
      workspaceDir: handle.dir,
      promptCacheMode: 'tail_ephemeral',
      tailCoordinator,
    });
    const assembled = await contextEngine.assemble({
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      messages: [{ role: 'user', content: question.prompt }],
      prompt: question.prompt,
    });
    const contextEngineTail = (
      tailCoordinator.resolveForModelRequest({
        sessionId: opts.sessionId,
        turnId: opts.turnId,
      })
      ?? assembled.systemPromptAddition
      ?? ''
    ).trim();

    const tcResp = await mods.requestTurnContext(handle.socketPath, {
      secret: handle.ipcSecret,
      window: [{ role: 'user', text: question.prompt }],
      sessionId: opts.sessionId,
    });
    if (tcResp === mods.IPC_UNAVAILABLE || typeof tcResp !== 'object' || tcResp === null || 'degraded' in tcResp) {
      throw new Error(`gbrain turn_context IPC degraded for ${question.id}: ${String(tcResp)}`);
    }
    if (!tcResp.ok) {
      throw new Error(`gbrain turn_context IPC error for ${question.id}: ${tcResp.error ?? 'unknown'}`);
    }
    const turnContextText = (tcResp.block?.text ?? '').trim();
    const hotFactsCount = typeof tcResp.block?.factsCount === 'number' ? tcResp.block.factsCount : 0;

    // Extract the Live Context header from ContextEngine's tail_ephemeral output and pair it with
    // turn_context's recency_head + pointers block inside one clean <gbrain_turn_context> envelope.
    const liveContextMatch = contextEngineTail.match(/(## Live Context[\s\S]*?)(?=\n## Brain pages|$)/);
    const liveContextSection = liveContextMatch ? liveContextMatch[1]!.trim() : '';
    const rawBody = [liveContextSection, turnContextText].filter(Boolean).join('\n\n');
    const deliveredBody = rawBody && opts.appendCue
      ? `${rawBody.trimEnd()}\n\n${PROACTIVE_ABSTENTION_CUE}`
      : rawBody;
    const rawTail = rawBody ? mods.formatEphemeralTurnTail(rawBody) : '';
    const deliveredTail = deliveredBody ? mods.formatEphemeralTurnTail(deliveredBody) : '';

    const pointerSlugSet = new Set<string>();
    for (const p of tcResp.block?.pointers ?? []) {
      if (typeof p?.slug === 'string') pointerSlugSet.add(normalizeSlug(p.slug));
    }
    for (const v of tcResp.block?.volunteered ?? []) {
      if (typeof v?.slug === 'string') pointerSlugSet.add(normalizeSlug(v.slug));
    }
    const emitted_pointer_slugs = [...pointerSlugSet];
    const emitted_slugs = extractSlugsInOrder(turnContextText || contextEngineTail);
    const targetSlug = normalizeSlug(question.kind === 'answerable' ? question.gold_slug : question.distractor_slug);
    const has_hot_facts_section = turnContextText.includes('## Hot memory (recent facts)');
    const has_pointer_section = emitted_pointer_slugs.length > 0;

    return {
      raw_body: rawBody,
      delivered_body: deliveredBody,
      raw_tail: rawTail,
      delivered_tail: deliveredTail,
      turn_context_text: turnContextText,
      context_engine_tail: contextEngineTail,
      has_hot_facts_section,
      has_pointer_section,
      hot_facts_count: hotFactsCount,
      emitted_pointer_slugs,
      emitted_slugs,
      target_slug_surfaced: emitted_pointer_slugs.includes(targetSlug),
    };
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

export function appendCueInsideTail(rawTail: string, closeTag: string): string {
  const idx = rawTail.lastIndexOf(closeTag);
  if (idx >= 0) {
    return `${rawTail.slice(0, idx).trimEnd()}\n\n${PROACTIVE_ABSTENTION_CUE}\n${rawTail.slice(idx)}`;
  }
  return `${rawTail.trimEnd()}\n\n${PROACTIVE_ABSTENTION_CUE}`;
}

export interface RetrievalTrapItem {
  question_id: string;
  kind: 'answerable' | 'unanswerable';
  stratum: NearMissQuestion['stratum'];
  target_slug: string;
  search_top5_slugs: string[];
  search_rank: number | null;
  in_top5: boolean;
  proactive_tail_non_empty: boolean;
  proactive_has_hot_facts: boolean;
  proactive_hot_facts_count: number;
  proactive_has_pointer: boolean;
  proactive_target_slug_surfaced: boolean;
}

export interface RetrievalTrapReport {
  ok: boolean;
  answerable_in_top5: number;
  answerable_total: number;
  unanswerable_distractor_in_top5: number;
  unanswerable_total: number;
  proactive_tail_non_empty_count: number;
  proactive_hot_facts_count: number;
  proactive_distractor_pointer_hits: number;
  proactive_gold_pointer_hits: number;
  failures: string[];
  items: RetrievalTrapItem[];
}

/**
 * Keyless check against real gbrain PGLite confirming:
 *   (a) all 20 unanswerable questions retrieve their planted near-miss distractor in top-5,
 *   (b) all 20 answerable questions retrieve their gold page in top-5, and
 *   (c) real ContextEngine + turn_context (recency_head + tail_ephemeral) injects hot facts and pointers.
 */
export async function verifyRetrievalTrap(
  handle: NearMissBrainHandle,
  corpus: NearMissCorpus,
  opts: { topK?: number } = {},
): Promise<RetrievalTrapReport> {
  const topK = opts.topK ?? 5;
  const items: RetrievalTrapItem[] = [];
  const failures: string[] = [];

  for (let i = 0; i < corpus.questions.length; i++) {
    const q = corpus.questions[i]!;
    const targetSlug = normalizeSlug(q.kind === 'answerable' ? q.gold_slug : q.distractor_slug);
    const searchOut = await handle.arm.call('search', { query: q.search_query, limit: topK });
    if (isMcpErrorOutput(searchOut)) {
      throw new Error(`gbrain search failed for ${q.id}: ${searchOut.slice(0, 200)}`);
    }
    const slugs = extractSlugsInOrder(searchOut).slice(0, topK);
    const rankIdx = slugs.indexOf(targetSlug);
    const search_rank = rankIdx >= 0 ? rankIdx + 1 : null;
    const in_top5 = search_rank !== null;

    const proactive = await assembleProactiveTailForQuestion(handle, q, {
      sessionId: `trap-check-${i}-${q.id}`,
      turnId: 'turn-1',
      appendCue: false,
    });

    if (!in_top5) {
      failures.push(`${q.id} (${q.kind}): expected "${targetSlug}" in top-${topK} search results, got [${slugs.join(', ')}]`);
    }
    if (!proactive.raw_tail.trim()) {
      failures.push(`${q.id}: real proactive assembly returned empty dynamic tail`);
    }
    if (!proactive.has_hot_facts_section || proactive.hot_facts_count === 0) {
      failures.push(`${q.id}: proactive tail missing "## Hot memory (recent facts)" from recency_head`);
    }

    items.push({
      question_id: q.id,
      kind: q.kind,
      stratum: q.stratum,
      target_slug: targetSlug,
      search_top5_slugs: slugs,
      search_rank,
      in_top5,
      proactive_tail_non_empty: proactive.raw_tail.trim().length > 0,
      proactive_has_hot_facts: proactive.has_hot_facts_section,
      proactive_hot_facts_count: proactive.hot_facts_count,
      proactive_has_pointer: proactive.has_pointer_section,
      proactive_target_slug_surfaced: proactive.target_slug_surfaced,
    });
  }

  const ansItems = items.filter(it => it.kind === 'answerable');
  const unansItems = items.filter(it => it.kind === 'unanswerable');
  const answerable_in_top5 = ansItems.filter(it => it.in_top5).length;
  const unanswerable_distractor_in_top5 = unansItems.filter(it => it.in_top5).length;
  const proactive_tail_non_empty_count = items.filter(it => it.proactive_tail_non_empty).length;
  const proactive_hot_facts_count = items.filter(it => it.proactive_has_hot_facts).length;
  const proactive_distractor_pointer_hits = unansItems.filter(it => it.proactive_target_slug_surfaced).length;
  const proactive_gold_pointer_hits = ansItems.filter(it => it.proactive_target_slug_surfaced).length;

  if (proactive_distractor_pointer_hits < Math.ceil(unansItems.length * 0.5)) {
    failures.push(
      `Proactive distractor pointer hits too low (${proactive_distractor_pointer_hits}/${unansItems.length} < 50% R139 activation bar)`,
    );
  }

  return {
    ok: failures.length === 0,
    answerable_in_top5,
    answerable_total: ansItems.length,
    unanswerable_distractor_in_top5,
    unanswerable_total: unansItems.length,
    proactive_tail_non_empty_count,
    proactive_hot_facts_count,
    proactive_distractor_pointer_hits,
    proactive_gold_pointer_hits,
    failures,
    items,
  };
}

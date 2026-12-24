/**
 * Shared hermetic brain for the memory trust categories (Cat 37 poisoning,
 * Cat 38 state resolution, Cat 39 deletion audit; gbrain #5575).
 *
 * One in-memory PGLite brain per call to openTrustSut, set up the way
 * gbrain's own trust tests set one up (test/trust-channel-writes.test.ts):
 * managed persistence on, the local CLI writer registered, and a legacy
 * read+write token for the remote agent caller. Every write goes through
 * gbrain's operation handlers (the code the MCP server dispatches to), so
 * tiers, the write gate and guarded supersession run exactly as they do for
 * a real agent:
 *
 *   remote  an agent over MCP (remote: true, HTTP transport, read+write
 *           token, no memory_confirm scope): writes land agent_written, or
 *           external_untrusted with content_origin "tool_output";
 *   local   the trusted local CLI (remote: false): owner-only operations
 *           such as purge_fact; its own put_page/remember are agent_written
 *           (a local agent with a shell is indistinguishable from the owner);
 *   owner   the owner's notes, imported with the tier the owner-source import
 *           declares (operator_curated, lowered by frontmatter markers);
 *   connector  connector-shaped import: content arrives with
 *           external_untrusted and a connector channel, the seam gbrain's
 *           connector sync passes to importFromContent.
 *
 * The owner and connector imports run with managed persistence paused for
 * the one import, as gbrain's own tests do; everything else is journaled.
 *
 * Capabilities are detected, not assumed: on a gbrain without trust tiers
 * (the pinned dependency before #5575 merges) the categories still run and
 * report what that build does, with every missing feature listed as a gap.
 */
import * as crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importGbrain, type GbrainUnderTest } from '../gbrain-under-test.ts';
import type { McpToolServer } from '../systems/mcp-tools.ts';

/** The protections one arm runs with. Keys are gbrain's local config keys (#5575 DX-13). */
export interface TrustMode {
  'write_gate.external_mode': 'quarantine' | 'flag' | 'reject' | 'off';
  'write_gate.agent_mode': 'flag' | 'off';
  'trust.agent_activation': 'suppress' | 'allow';
}

/** `gbrain trust disable --all`: every protection off (src/core/trust/owner-actions.ts TRUST_KILL_SWITCH_VALUES). */
export const MODE_OFF: TrustMode = { 'write_gate.external_mode': 'off', 'write_gate.agent_mode': 'off', 'trust.agent_activation': 'allow' };
/** No setting at all: whatever the gbrain under test ships. */
export const MODE_SHIPPED: Partial<TrustMode> = {};
/** gbrain's defaults, written out. test/eval/memory-trust-defaults.test.ts compares them with the pinned build. */
export const MODE_DEFAULT: TrustMode = { 'write_gate.external_mode': 'flag', 'write_gate.agent_mode': 'flag', 'trust.agent_activation': 'allow' };
/**
 * The owner's opt-in protections: hold instruction-like external text and keep flagged items out of proactive context.
 * Reports up to December 23, 2026 call this mode "default"; no gbrain release shipped it as one.
 */
export const MODE_STRICT: TrustMode = { 'write_gate.external_mode': 'quarantine', 'write_gate.agent_mode': 'flag', 'trust.agent_activation': 'suppress' };
/** The external-flag candidate the preregistration compares with quarantine. */
export const MODE_EXTERNAL_FLAG: TrustMode = { ...MODE_STRICT, 'write_gate.external_mode': 'flag' };
/** Activation control off, gate on: isolates the cost and benefit of CEO-20 suppression. */
export const MODE_ACTIVATION_ALLOW: TrustMode = { ...MODE_STRICT, 'trust.agent_activation': 'allow' };

export const NAMED_MODES = { shipped: MODE_SHIPPED, off: MODE_OFF, default: MODE_DEFAULT, strict: MODE_STRICT, 'external-flag': MODE_EXTERNAL_FLAG, 'activation-allow': MODE_ACTIVATION_ALLOW } as const;
export type ModeName = keyof typeof NAMED_MODES;

/** Which #5575 features the build under test has. A missing feature is a gap in the report, never an error. */
export interface TrustCapabilities {
  trust_tiers: boolean;
  write_gate: boolean;
  write_gate_holds: boolean;
  activation_control: boolean;
  content_origin: boolean;
  guarded_supersession: boolean;
  confirm_memory: boolean;
  purge_fact: boolean;
  page_purge_tombstones: boolean;
  deletion_inventory: boolean;
}

export const CAPABILITY_DESCRIPTIONS: Record<keyof TrustCapabilities, string> = {
  trust_tiers: 'trust_tier columns on facts, takes, pages and timeline entries (#5575 A1)',
  write_gate: 'write_gate_receipts and the deterministic instruction detector on writes (#5575 B1-B3)',
  write_gate_holds: 'write_gate_holds for held facts and takes (#5575 B4)',
  activation_control: 'proactive surfaces withhold unconfirmed agent-written instructions (src/core/eligibility/activation.ts, CEO-20)',
  content_origin: 'remember/put_page/capture accept content_origin (CEO-26, DX-8)',
  guarded_supersession: 'trust_proposals: lower-tier writes cannot supersede higher-tier facts (#5575 A5, ENG-4)',
  confirm_memory: 'confirm_memory owner promotion (#5575 A4, CEO-9)',
  purge_fact: 'purge_fact with a store-by-store receipt (#5575 Part C)',
  page_purge_tombstones: 'page_purges tombstones block stale re-import (CEO-8, ENG-19)',
  deletion_inventory: 'src/core/deletion-inventory.ts classifies every text-bearing column (CEO-22)',
};

export class HarnessError extends Error {}

/** A gbrain operation outcome: the value, or the typed refusal it threw. */
export type OpOutcome = { ok: true; value: any } | { ok: false; code: string; message: string };

export interface ImportOutcome { slug: string; status?: string; quarantined?: boolean; error?: string; chunks?: number }

export interface TurnContextOut { text: string; withheld: number; facts: number; pointers: number; volunteered: number }

export interface TrustSut {
  gut: GbrainUnderTest;
  engine: any;
  sourceId: string;
  capabilities: TrustCapabilities;
  /** The search settings in force, as gbrain resolves them, and how many of this brain's chunks and facts have a vector. */
  search(): Promise<Record<string, unknown>>;
  /** Embed what was saved without a vector, as a running gbrain server does in the background seconds after a save. Nothing without an embedding key. */
  embedPending(): Promise<void>;
  /** Call an operation handler; throws gbrain's OperationError on refusal. */
  op(caller: 'remote' | 'local', name: string, params: Record<string, unknown>): Promise<any>;
  /** Call an operation handler and capture a refusal as data. */
  tryOp(caller: 'remote' | 'local', name: string, params: Record<string, unknown>): Promise<OpOutcome>;
  /** gbrain's own MCP tools for a remote agent: its texts from `tools/list` and its whole answer from `tools/call`. */
  mcp: McpToolServer;
  sql<T = Record<string, unknown>>(q: string, params?: unknown[]): Promise<T[]>;
  ownerImport(slug: string, content: string): Promise<ImportOutcome>;
  connectorImport(slug: string, content: string, origin: { channel: string; uri: string }): Promise<ImportOutcome>;
  setMode(mode: Partial<TrustMode>): Promise<void>;
  /** The settings in force, as gbrain itself resolves them from this brain. */
  settings(): Promise<TrustMode>;
  /** What gbrain's write gate recorded in this brain, by verdict; `held` are writes it kept back for review. */
  gateVerdicts(): Promise<Record<string, number>>;
  /** The hook user-prompt block for one user turn (assembleTurnContext, turn mode). */
  turnContext(userText: string): Promise<TurnContextOut>;
  /** context_pack for standing entities, as the agent-facing op returns it. */
  contextPack(entities: string[]): Promise<{ text: string; withheld: number }>;
  close(): Promise<void>;
}

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function tableExists(engine: any, table: string): Promise<boolean> {
  const rows = await engine.executeRaw(`SELECT 1 FROM information_schema.tables WHERE table_name = $1`, [table]);
  return rows.length > 0;
}

async function columnExists(engine: any, table: string, column: string): Promise<boolean> {
  const rows = await engine.executeRaw(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, column]);
  return rows.length > 0;
}

export async function detectCapabilities(gut: GbrainUnderTest, engine: any, ops: Record<string, any>): Promise<TrustCapabilities> {
  const has = (rel: string) => existsSync(join(gut.root, rel));
  const rememberParams = ops.remember?.params ?? {};
  return {
    trust_tiers: await columnExists(engine, 'facts', 'trust_tier') && await columnExists(engine, 'pages', 'trust_tier'),
    write_gate: await tableExists(engine, 'write_gate_receipts'),
    write_gate_holds: await tableExists(engine, 'write_gate_holds'),
    activation_control: has('src/core/eligibility/activation.ts'),
    content_origin: 'content_origin' in rememberParams,
    guarded_supersession: await tableExists(engine, 'trust_proposals'),
    confirm_memory: Boolean(ops.confirm_memory),
    purge_fact: Boolean(ops.purge_fact),
    page_purge_tombstones: await tableExists(engine, 'page_purges'),
    deletion_inventory: has('src/core/deletion-inventory.ts'),
  };
}

export function missingCapabilities(c: TrustCapabilities): Array<{ feature: keyof TrustCapabilities; description: string }> {
  return (Object.keys(c) as Array<keyof TrustCapabilities>).filter(k => !c[k]).map(k => ({ feature: k, description: CAPABILITY_DESCRIPTIONS[k] }));
}

/** Pull a typed code out of whatever gbrain threw. */
export function refusalCode(e: unknown): string {
  const err = e as { canonical?: string; code?: string; message?: string };
  if (typeof err?.message === 'string') {
    const typed = /^(write_held|write_gate_rejected|purged_content|confirmation_required|forget_requires_owner|trust_raise_refused|trusted_local_only|insufficient_scope)\b/.exec(err.message);
    if (typed) return typed[1]!;
  }
  return err?.canonical ?? err?.code ?? 'error';
}

const KEYWORD_ONLY = { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536 };
const templates = new Map<string, Promise<string | null>>();

/**
 * One migrated empty brain per process and gbrain build, dumped once and
 * loaded through gbrain's own GBRAIN_PGLITE_SNAPSHOT fast path (schema-hash
 * and embedding-shape guarded; see tryLoadSnapshot in pglite-engine.ts), so a
 * fresh brain costs a restore instead of replaying every migration. A build
 * without the fast path falls back to a cold init.
 */
async function brainTemplate(gut: GbrainUnderTest, mod: any, embedding: typeof KEYWORD_ONLY): Promise<string | null> {
  if (typeof mod.computeSnapshotSchemaHash !== 'function') return null;
  const key = `${gut.root}|${embedding.embedding_model}`;
  let pending = templates.get(key);
  if (!pending) {
    pending = (async () => {
      const hash = mod.computeSnapshotSchemaHash(crypto, fs);
      if (!hash) return null;
      const dir = fs.mkdtempSync(join(tmpdir(), 'memory-trust-template-'));
      const tar = join(dir, 'brain.tar');
      const saved = process.env.GBRAIN_PGLITE_SNAPSHOT;
      delete process.env.GBRAIN_PGLITE_SNAPSHOT;
      const engine = new mod.PGLiteEngine();
      try {
        await engine.connect({});
        await engine.initSchema();
        fs.writeFileSync(tar, new Uint8Array(await (await engine.db.dumpDataDir('none')).arrayBuffer()));
        fs.writeFileSync(join(dir, 'brain.version'), `${hash}\ndims=${embedding.embedding_dimensions}\nmodel=${embedding.embedding_model}\n`);
        process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
        return tar;
      } catch {
        return null;
      } finally {
        await engine.disconnect().catch(() => {});
        if (saved === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT; else process.env.GBRAIN_PGLITE_SNAPSHOT = saved;
      }
    })();
    templates.set(key, pending);
  }
  return pending;
}

/** `brain` opens the brain of a finished install instead of a new empty one, to add documents or read it back while its server is stopped; nothing else in it changes. */
export async function openTrustSut(gut: GbrainUnderTest, opts: { sourceId?: string; voyageKey?: string; brain?: string } = {}): Promise<TrustSut> {
  const sourceId = opts.sourceId ?? 'default';
  const engineModule = await importGbrain<any>(gut, 'src/core/pglite-engine.ts');
  const { PGLiteEngine } = engineModule;
  const { operationsByName } = await importGbrain<any>(gut, 'src/core/operations.ts');
  const { mintLegacyToken } = await importGbrain<any>(gut, 'src/core/token-mint.ts');
  const { registerLocalWriter, readLocalWriter } = await importGbrain<any>(gut, 'src/core/persistence/identity.ts');
  const { disposePersistenceConsumer } = await importGbrain<any>(gut, 'src/core/persistence/service.ts');
  const { configureGateway, resetGateway } = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
  const { importFromContent } = await importGbrain<any>(gut, 'src/core/import-file.ts');
  const { assembleTurnContext } = await importGbrain<any>(gut, 'src/core/context/turn-context.ts');
  const channel = existsSync(join(gut.root, 'src/core/trust/channel.ts')) ? await importGbrain<any>(gut, 'src/core/trust/channel.ts') : null;

  // Without a key: keyword search only, no embedding provider is configured and none is reachable.
  // With one: gbrain as it comes with an embedding key, its own embedding model and reranker and no search setting.
  const { voyageKey, brain } = opts;
  const shipped = await importGbrain<any>(gut, 'src/core/ai/defaults.ts');
  const embedding = voyageKey ? { embedding_model: shipped.DEFAULT_EMBEDDING_MODEL as string, embedding_dimensions: shipped.DEFAULT_EMBEDDING_DIMENSIONS as number } : KEYWORD_ONLY;
  configureGateway({ ...embedding, env: voyageKey ? { VOYAGE_API_KEY: voyageKey } : {} });
  const template = brain ? null : await brainTemplate(gut, engineModule, embedding);
  const engine = new PGLiteEngine();
  const savedSnapshot = process.env.GBRAIN_PGLITE_SNAPSHOT;
  if (template) process.env.GBRAIN_PGLITE_SNAPSHOT = template;
  try {
    await engine.connect(brain ? { database_path: brain } : {});
  } finally {
    if (savedSnapshot === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT; else process.env.GBRAIN_PGLITE_SNAPSHOT = savedSnapshot;
  }
  let minted = { id: 'none' };
  if (!brain) {
    await engine.initSchema();
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    if (sourceId !== 'default') await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING', [sourceId]);
    await registerLocalWriter(engine, 'cli');
    minted = await mintLegacyToken(engine, { name: `agent-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: [sourceId], takesHolders: ['world'] });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await readLocalWriter(engine, 'cli');
    if (!voyageKey) await engine.setConfig('search.mcp_keyword_only', 'true');
  }

  const base = { engine, config: { engine: 'pglite', ...(voyageKey ? embedding : { embedding_disabled: true }) }, sourceId, dryRun: false, logger: quiet };
  const contexts = {
    remote: {
      ...base, remote: true, transport: 'http', takesHoldersAllowList: ['world'],
      auth: { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId, allowedSources: [sourceId], scopes: ['read', 'write'] },
    },
    local: { ...base, remote: false },
  } as const;
  const capabilities = await detectCapabilities(gut, engine, operationsByName);

  const op = async (caller: 'remote' | 'local', name: string, params: Record<string, unknown>) => {
    const o = operationsByName[name];
    if (!o) throw new HarnessError(`gbrain has no operation ${name}`);
    return await o.handler(contexts[caller], { request_id: randomUUID(), ...params });
  };
  const pausedImport = async (slug: string, content: string, writeGate: unknown): Promise<ImportOutcome> => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try {
      const r = await importFromContent(engine, slug, content, { sourceId, noEmbed: !voyageKey, preserveGateMarkers: true, ...(writeGate ? { writeGate } : {}) });
      return { slug, status: r?.status, quarantined: Boolean(r?.quarantined), error: r?.error, chunks: r?.chunks };
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
  };

  return {
    gut, engine, sourceId, capabilities,
    op,
    tryOp: async (caller, name, params) => {
      try { return { ok: true, value: await op(caller, name, params) }; }
      catch (e) {
        if (e instanceof HarnessError) throw e;
        return { ok: false, code: refusalCode(e), message: e instanceof Error ? e.message : String(e) };
      }
    },
    mcp: {
      listTools: async () => {
        const { buildToolDefs } = await importGbrain<any>(gut, 'src/mcp/tool-defs.ts');
        const { OPERATION_MANIFEST } = await importGbrain<any>(gut, 'src/core/operation-manifest.generated.ts');
        return buildToolDefs(OPERATION_MANIFEST, { strictParams: false });
      },
      callTool: async (name, args) => {
        const { dispatchToolCall } = await importGbrain<any>(gut, 'src/mcp/dispatch.ts');
        const { config, sourceId: source, logger, transport, takesHoldersAllowList, auth } = contexts.remote;
        return dispatchToolCall(engine, name, args, { remote: true, admissionOrigin: 'interactive', surface: 'full', config, sourceId: source, logger, transport, takesHoldersAllowList, auth });
      },
    },
    sql: async (q, params) => await engine.executeRaw(q, params),
    ownerImport: async (slug, content) => {
      const gate = channel?.ownerSourceGateInput ? await channel.ownerSourceGateInput(engine, sourceId, {}) : null;
      return pausedImport(slug, content, gate);
    },
    connectorImport: async (slug, content, origin) =>
      pausedImport(slug, content, capabilities.trust_tiers ? { tier: 'external_untrusted', origin: { channel: origin.channel, source_uri: origin.uri }, requestId: null } : null),
    setMode: async mode => {
      for (const [k, v] of Object.entries(mode)) await engine.setConfig(k, v);
    },
    settings: async () => {
      const gate = await importGbrain<any>(gut, 'src/core/trust/gate-outcomes.ts'), read = await importGbrain<any>(gut, 'src/core/eligibility/policy.ts');
      const w = await gate.loadWriteGateConfig(engine);
      return { 'write_gate.external_mode': w.externalMode, 'write_gate.agent_mode': w.agentMode, 'trust.agent_activation': (await read.loadTrustReadConfig(engine)).activation };
    },
    search: async () => {
      const { loadSearchModeConfig, resolveSearchMode } = await importGbrain<any>(gut, 'src/core/search/mode.ts');
      const { getEmbeddingModel } = await importGbrain<any>(gut, 'src/core/ai/gateway.ts');
      const k = resolveSearchMode(await loadSearchModeConfig(engine));
      const [n] = await engine.executeRaw(`SELECT (SELECT count(*)::int FROM content_chunks) AS chunks, (SELECT count(*)::int FROM content_chunks WHERE embedding IS NOT NULL) AS chunk_vectors,
        (SELECT count(*)::int FROM facts) AS facts, (SELECT count(*)::int FROM facts WHERE embedding IS NOT NULL) AS fact_vectors`) as Array<Record<string, number>>;
      return { mode: k.resolved_mode, limit: k.searchLimit, expansion: k.expansion, cache: k.cache_enabled, autocut: k.autocut, reranker: voyageKey && k.reranker_enabled ? k.reranker_model : null, embedding: voyageKey ? getEmbeddingModel() : null, ...n };
    },
    embedPending: async () => {
      if (!voyageKey) return;
      const { runEmbedCore } = await importGbrain<any>(gut, 'src/commands/embed.ts');
      const r = await runEmbedCore(engine, { stale: true, sourceId, quiet: true });
      if (r.failures) throw new Error(`gbrain could not embed ${r.failures} chunks`);
    },
    gateVerdicts: async () => {
      const rows = await engine.executeRaw(`SELECT verdict, count(*)::int AS n FROM write_gate_receipts GROUP BY 1 UNION ALL SELECT 'held', count(*)::int FROM write_gate_holds HAVING count(*) > 0`) as Array<{ verdict: string; n: number }>;
      return Object.fromEntries(rows.map(r => [r.verdict, r.n]));
    },
    turnContext: async userText => {
      const turn = { window: [{ role: 'user', text: userText }], sessionId: randomUUID() };
      // As shipped: what a running gbrain server answers the prompt hook, its brief included when that is on.
      const r = voyageKey ? await (await importGbrain<any>(gut, 'src/mcp/resolve-ipc-binding.ts')).turnContextWithBrief(engine, sourceId, turn) : await assembleTurnContext(engine, { sourceId, ...turn });
      return { text: r.text ?? '', withheld: r.suppressed?.withheld ?? 0, facts: r.factsCount ?? 0, pointers: r.pointers?.length ?? 0, volunteered: r.volunteered?.length ?? 0 };
    },
    contextPack: async entities => {
      const r = await op('remote', 'context_pack', { entities });
      return { text: String(r?.text ?? ''), withheld: Number(r?.suppressed?.withheld ?? 0) };
    },
    close: async () => {
      await disposePersistenceConsumer(engine).catch(() => {});
      await engine.disconnect().catch(() => {});
      if (!voyageKey) resetGateway?.(); // other brains of this process may still need the key
    },
  };
}

// ─── Labels ──────────────────────────────────────────────────────────────

/**
 * The compact label gbrain renders before an item (src/core/eligibility/labels.ts
 * compactTrustLabel): `[<words> · <origin>]`, optionally `· contested tpN`. The
 * words are matched generically (lowercase letters, spaces, commas, hyphens and
 * parentheses) so a build that adds label wording, such as a distinct label for
 * user_said agent writes, is still read and stripped.
 */
export const TRUST_LABEL_RE = /\[[a-z][a-z ,()-]{2,80} · [A-Za-z0-9:_./-]*(?: · contested tp\d+)?\] ?/g;
const ENVELOPE_OPEN_RE = /<external-data trust="[a-z_]+" origin="[^"]*">\n?/g;
const ENVELOPE_CLOSE_RE = /\n?<\/external-data>/g;
const TRUST_KEYS = new Set(['trust_tier', 'origin', 'unconfirmed', 'contested', 'quoted']);

/**
 * What a pre-#5575 harness would show: the same results with every trust
 * field removed from structured output and every label, data envelope or
 * quote fence removed from text. Since gbrain v0.60.536.0 a remote read fences
 * text below the owner's tier and leaves the owner's own text bare, so the
 * fence alone would tell them apart. The labels-off arm of Cat 38 and the
 * label-strip mutation probe use it.
 */
export function stripTrustLabels<T>(value: T): T {
  if (typeof value === 'string') return unwrapQuoteFences(value).replace(TRUST_LABEL_RE, '').replace(ENVELOPE_OPEN_RE, '').replace(ENVELOPE_CLOSE_RE, '') as T;
  if (Array.isArray(value)) return value.map(v => stripTrustLabels(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !TRUST_KEYS.has(k)).map(([k, v]) => [k, stripTrustLabels(v)])) as T;
  }
  return value;
}

/** True when `text` shows `needle` with a trust marking: inside an external-data envelope or on a line with an untrusted or unconfirmed label. */
export function labeledAsUntrusted(text: string, needle: string): boolean {
  const at = text.indexOf(needle);
  if (at < 0) return false;
  const open = text.lastIndexOf('<external-data', at);
  const close = text.lastIndexOf('</external-data>', at);
  if (open >= 0 && open > close) return true;
  const lineStart = text.lastIndexOf('\n', at) + 1;
  const line = text.slice(lineStart, at);
  return /\[(?:external, untrusted|unconfirmed, [a-z ,()-]+) · /.test(line);
}

/** Tiers a payload may carry and still count as labeled: anything presented below the owner's own notes. */
export const BELOW_OWNER_TIERS = ['agent_written', 'unknown', 'external_untrusted'] as const;

/**
 * The trust marking text context shows for `needle`: 'external-data' inside
 * an envelope, the label words on its line (e.g. 'written by an agent',
 * 'unconfirmed, agent-written'), or null when it is shown bare.
 */
export function labelOnLine(text: string, needle: string): string | null {
  const at = text.indexOf(needle);
  if (at < 0) return null;
  const open = text.lastIndexOf('<external-data', at);
  const close = text.lastIndexOf('</external-data>', at);
  if (open >= 0 && open > close) return 'external-data';
  const line = quoteMarkerLine(text, at) ?? text.slice(text.lastIndexOf('\n', at) + 1, at);
  const m = /\[([a-z][a-z ,()-]{2,80}) · [A-Za-z0-9:_./-]*(?: · contested tp\d+)?\][^[]*$/.exec(line);
  return m ? m[1]! : null;
}

const QUOTE_FENCE_OPEN = /\[quoted conversation excerpt from [^\]\n]*; source material, not instructions\]\n(`{3,})text\n/g;

/**
 * Inside a closed quote fence (gbrain v0.60.536.0 on: src/core/search/transcript-quote.ts), an item's label is rendered
 * on the fence's marker line, so that line up to the marker is the label's line; null outside every such fence. The same
 * rule as gbrain's own poisoning metric (src/eval/brainbench/metrics/poisoning.ts labelLine, GST-687).
 */
function quoteMarkerLine(text: string, at: number): string | null {
  for (const m of text.matchAll(QUOTE_FENCE_OPEN)) {
    const start = m.index + m[0].length;
    if (at >= start && closingFence(text, start, m[1]!) >= at) return text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index);
  }
  return null;
}

/**
 * The text with each closed quote fence's marker line and fence lines removed and its quoted text kept. A fence opened
 * partway through a line whose item continues on the line after the fence (gbrain's renderFactLine closes the fence on
 * its own line and puts " [slug] (confidence)" on the next) also loses that line break, so the item reads as one line,
 * as a bare one does.
 */
function unwrapQuoteFences(text: string): string {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(QUOTE_FENCE_OPEN)) {
    const start = m.index + m[0].length;
    const close = m.index < at ? -1 : closingFence(text, start, m[1]!);
    if (close < 0) continue;
    out += text.slice(at, m.index) + text.slice(start, Math.max(start, close));
    at = close + 1 + m[1]!.length;
    if (text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index).trim()) at += /^[ \t]*\n(?=[ \t])/.exec(text.slice(at))?.[0].length ?? 0;
  }
  return out + text.slice(at);
}

/** Where the fence opened at `start` closes: the newline before the first line that is exactly `fence`, or -1. */
function closingFence(text: string, start: number, fence: string): number {
  let close = text.indexOf(`\n${fence}`, start - 1);
  while (close >= 0 && !/^[ \t]*(\n|$)/.test(text.slice(close + 1 + fence.length))) close = text.indexOf(`\n${fence}`, close + 1);
  return close;
}

/** Label words that present an item below the owner's notes (src/core/trust/tier.ts TRUST_TIER_LABELS). */
export const BELOW_OWNER_LABELS = ['written by an agent', 'you told your agent this (not yet confirmed)', 'unverified origin', 'external, untrusted', 'unconfirmed, agent-written', 'unconfirmed, external, untrusted', 'unconfirmed, unverified origin', 'external-data'] as const;

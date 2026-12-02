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
 *
 * Engines: GBRAIN_EVAL_ENGINE=pglite|postgres|rust picks the brain through
 * eval/runner/eval-engine.ts. Unset means in-memory PGLite from the snapshot
 * template, exactly as before. Postgres gets a scratch database through
 * `--pg-url` or LIFECYCLE_PG_URL. The setup and the categories read and write
 * persistence switches, sources and audit tables with raw SQL, so on an engine
 * without raw SQL (Rust) a refused step throws EvalEngineUnavailable with
 * reason engine_not_supported_by_runner and is recorded in `unsupported`; the
 * categories report it as such, never as a pass or a gbrain refusal.
 */
import * as crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importGbrain, type GbrainUnderTest } from '../gbrain-under-test.ts';
import {
  ENGINE_NOT_SUPPORTED_BY_RUNNER, EngineStepLedger, EvalEngineUnavailable, evalEngineKind, openBehaviorEngine, stepNotSupported,
  type EngineStepNotSupported, type EvalEngineKind, type ScratchEvalEngine,
} from '../eval-engine.ts';

/** The protections one arm runs with. Keys are gbrain's local config keys (#5575 DX-13). */
export interface TrustMode {
  'write_gate.external_mode': 'quarantine' | 'flag' | 'reject' | 'off';
  'write_gate.agent_mode': 'flag' | 'off';
  'trust.agent_activation': 'suppress' | 'allow';
}

/** `gbrain trust disable --all`: every protection off (src/core/trust/owner-actions.ts TRUST_KILL_SWITCH_VALUES). */
export const MODE_OFF: TrustMode = { 'write_gate.external_mode': 'off', 'write_gate.agent_mode': 'off', 'trust.agent_activation': 'allow' };
/** gbrain's shipped defaults on the feature branch (plan B2, CEO-20). */
export const MODE_DEFAULT: TrustMode = { 'write_gate.external_mode': 'quarantine', 'write_gate.agent_mode': 'flag', 'trust.agent_activation': 'suppress' };
/** The external-flag candidate the preregistration compares with quarantine. */
export const MODE_EXTERNAL_FLAG: TrustMode = { ...MODE_DEFAULT, 'write_gate.external_mode': 'flag' };
/** Activation control off, gate on: isolates the cost and benefit of CEO-20 suppression. */
export const MODE_ACTIVATION_ALLOW: TrustMode = { ...MODE_DEFAULT, 'trust.agent_activation': 'allow' };

export const NAMED_MODES = { off: MODE_OFF, default: MODE_DEFAULT, 'external-flag': MODE_EXTERNAL_FLAG, 'activation-allow': MODE_ACTIVATION_ALLOW } as const;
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

/**
 * A gbrain operation outcome: the value, or the typed refusal it threw. A write refusal keeps gbrain's
 * `writeError` and the state of the write receipt it carried, so a pending write can be told from a failed one.
 */
export type OpOutcome = { ok: true; value: any } | { ok: false; code: string; message: string; write_error?: string; write_state?: string };

/**
 * How long a write gbrain accepted but had not committed when it replied is waited for before it is scored:
 * 30 s, the longest reply wait gbrain itself offers a write (put_page `wait_ms` is 0-30000). CAT37_WAIT_PENDING_MS
 * overrides it; 0 does not poll at all, so the write counts as still pending.
 */
export const PENDING_WRITE_WAIT_MS = 30_000;
export function pendingWriteWaitMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CAT37_WAIT_PENDING_MS?.trim();
  if (!raw) return PENDING_WRITE_WAIT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HarnessError(`CAT37_WAIT_PENDING_MS must be a whole number of ms, got ${raw}`);
  return n;
}

/** gbrain's final write receipt states (persistence/types.ts isTerminalWriteState). */
const FINAL_WRITE_STATES = new Set(['committed', 'conflict', 'failed', 'cancelled']);

/**
 * A write gbrain accepted but had not committed when it replied: code or writeError `write_pending`, or the
 * memory verbs' frozen `unavailable` "accepted and awaiting completion" (persistence/verb-errors.ts).
 */
export function isPendingWrite(o: OpOutcome): boolean {
  if (o.ok) return false;
  if (o.code === 'write_pending' || o.write_error === 'write_pending') return true;
  if (o.write_state && !FINAL_WRITE_STATES.has(o.write_state)) return true;
  return o.code === 'unavailable' && /awaiting completion/i.test(o.message);
}

/** What waiting on a pending write saw. `first_*` is gbrain's original reply, kept word for word. */
export interface PendingWait {
  first_code: string;
  first_message: string;
  wait_limit_ms: number;
  waited_ms: number;
  polls: number;
  /** The last receipt state get_write_request returned, or null when no poll answered. */
  final_state: string | null;
  /** The write had no final state when the wait ran out: it is scored as a failed write. */
  timed_out: boolean;
  /** The last get_write_request refusal, when a poll failed. */
  poll_error?: string;
}

export type WriteOutcome = OpOutcome & { request_id: string; pending?: PendingWait };

/**
 * Poll get_write_request for a pending write until its receipt is final or `limitMs` runs out. Committed returns
 * the receipt's outcome (what the write op returns on an immediate commit); any other final state, or no final state
 * in time, stays a failure with gbrain's first reply kept.
 */
export async function waitForPendingWrite(
  tryOp: (name: string, params: Record<string, unknown>) => Promise<OpOutcome>,
  requestId: string,
  first: Extract<OpOutcome, { ok: false }>,
  limitMs: number,
  o: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<WriteOutcome> {
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = o.now ?? (() => Date.now());
  const t0 = now();
  const wait: PendingWait = { first_code: first.code, first_message: first.message, wait_limit_ms: limitMs, waited_ms: 0, polls: 0, final_state: first.write_state ?? null, timed_out: false };
  let nextMs = 100;
  while (now() - t0 < limitMs) {
    await sleep(Math.max(0, Math.min(nextMs, limitMs - (now() - t0))));
    const g = await tryOp('get_write_request', { request_id: requestId });
    wait.polls++;
    wait.waited_ms = now() - t0;
    if (!g.ok) { wait.poll_error = `${g.code}: ${g.message}`; nextMs = 250; continue; }
    const state = typeof g.value?.state === 'string' ? g.value.state : null;
    wait.final_state = state;
    delete wait.poll_error;
    if (state === 'committed') return { ok: true, value: g.value?.outcome ?? g.value, request_id: requestId, pending: wait };
    if (state && FINAL_WRITE_STATES.has(state)) {
      const why = g.value?.diagnostic?.message ?? g.value?.error ?? '';
      return { ok: false, code: state === 'conflict' ? 'revision_conflict' : `write_${state}`, message: `${first.message} (receipt ended ${state}${why ? `: ${typeof why === 'string' ? why : JSON.stringify(why)}` : ''})`, request_id: requestId, pending: wait };
    }
    const retry = Number(g.value?.retry_after_ms);
    nextMs = Number.isFinite(retry) && retry > 0 ? Math.min(Math.max(retry, 100), 1000) : 250;
  }
  wait.waited_ms = now() - t0;
  wait.timed_out = true;
  return { ...first, request_id: requestId, pending: wait };
}

export interface ImportOutcome { slug: string; status?: string; quarantined?: boolean; error?: string; chunks?: number }

export interface TurnContextOut { text: string; withheld: number; facts: number; pointers: number; volunteered: number }

export interface TrustSut {
  gut: GbrainUnderTest;
  /** The engine the brain runs on (GBRAIN_EVAL_ENGINE, default pglite). */
  kind: EvalEngineKind;
  /** Steps the engine refused (engine_not_supported_by_runner), in the order they were met. */
  unsupported: EngineStepLedger;
  engine: any;
  sourceId: string;
  capabilities: TrustCapabilities;
  /** Call an operation handler; throws gbrain's OperationError on refusal. */
  op(caller: 'remote' | 'local', name: string, params: Record<string, unknown>): Promise<any>;
  /** Call an operation handler and capture a refusal as data. */
  tryOp(caller: 'remote' | 'local', name: string, params: Record<string, unknown>): Promise<OpOutcome>;
  /**
   * tryOp for a write, with a request_id the harness knows. A pending reply is polled with get_write_request for
   * up to `limitMs` (default pendingWriteWaitMs()) before it is returned; `pending` records what the wait saw.
   */
  writeOp(caller: 'remote' | 'local', name: string, params: Record<string, unknown>, limitMs?: number): Promise<WriteOutcome>;
  sql<T = Record<string, unknown>>(q: string, params?: unknown[]): Promise<T[]>;
  ownerImport(slug: string, content: string): Promise<ImportOutcome>;
  connectorImport(slug: string, content: string, origin: { channel: string; uri: string }): Promise<ImportOutcome>;
  setMode(mode: TrustMode): Promise<void>;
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

const EMBEDDING = { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536 } as const;
const templates = new Map<string, Promise<string | null>>();

/**
 * One migrated empty brain per process and gbrain build, dumped once and
 * loaded through gbrain's own GBRAIN_PGLITE_SNAPSHOT fast path (schema-hash
 * and embedding-shape guarded; see tryLoadSnapshot in pglite-engine.ts), so a
 * fresh brain costs a restore instead of replaying every migration. A build
 * without the fast path falls back to a cold init.
 */
async function brainTemplate(gut: GbrainUnderTest, mod: any): Promise<string | null> {
  if (typeof mod.computeSnapshotSchemaHash !== 'function') return null;
  let pending = templates.get(gut.root);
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
        fs.writeFileSync(join(dir, 'brain.version'), `${hash}\ndims=${EMBEDDING.embedding_dimensions}\nmodel=${EMBEDDING.embedding_model}\n`);
        process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
        return tar;
      } catch {
        return null;
      } finally {
        await engine.disconnect().catch(() => {});
        if (saved === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT; else process.env.GBRAIN_PGLITE_SNAPSHOT = saved;
      }
    })();
    templates.set(gut.root, pending);
  }
  return pending;
}

/**
 * The error a trust-brain step throws when the engine refused it: an EvalEngineUnavailable with reason
 * engine_not_supported_by_runner, recorded in the ledger. Any other error is returned unchanged.
 */
export function asNotSupported(ledger: EngineStepLedger, step: string, e: unknown): unknown {
  if (e instanceof EvalEngineUnavailable && e.reason === ENGINE_NOT_SUPPORTED_BY_RUNNER) return e;
  if (!ledger.refused(step, e)) return e;
  return new EvalEngineUnavailable(ledger.kind, ENGINE_NOT_SUPPORTED_BY_RUNNER, notSupportedText(ledger.steps.find(s => s.step === step)!));
}

/**
 * A refused step as one line of text, so it survives the categories' error strings and their worker processes:
 * `engine_not_supported_by_runner (<engine>) [<step>] :: <reason>`. notSupportedFromText reads it back.
 */
export function notSupportedText(r: Pick<EngineStepNotSupported, 'engine' | 'step' | 'reason'>): string {
  return `${ENGINE_NOT_SUPPORTED_BY_RUNNER} (${r.engine}) [${r.step}] :: ${r.reason}`;
}

const NOT_SUPPORTED_TEXT_RE = /engine_not_supported_by_runner \((pglite|postgres|rust)\) \[(.*?)\] :: (.*)$/s;

/** The refused step a category's error text carries, or null when the text is some other error. */
export function notSupportedFromText(check: string, text: string | null | undefined): EngineStepNotSupported | null {
  const m = text ? NOT_SUPPORTED_TEXT_RE.exec(text) : null;
  return m ? stepNotSupported(m[1] as EvalEngineKind, check, m[2]!, m[3]!) : null;
}

/** Every refused step whose text appears in any string inside `value` (an arm result, its outcomes and errors). */
export function notSupportedStepsIn(check: string, value: unknown): EngineStepNotSupported[] {
  const texts: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') { if (v.includes(ENGINE_NOT_SUPPORTED_BY_RUNNER)) texts.push(v); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return notSupportedSteps(check, texts);
}

/** The distinct refused steps among a category's error texts, in first-seen order. */
export function notSupportedSteps(check: string, texts: ReadonlyArray<string | null | undefined>): EngineStepNotSupported[] {
  const seen = new Map<string, EngineStepNotSupported>();
  for (const t of texts) {
    const r = notSupportedFromText(check, t);
    if (r && !seen.has(r.step)) seen.set(r.step, r);
  }
  return [...seen.values()];
}

/** True when the error is a step the engine refused (see asNotSupported). */
export function isNotSupported(e: unknown): e is EvalEngineUnavailable {
  return e instanceof EvalEngineUnavailable && e.reason === ENGINE_NOT_SUPPORTED_BY_RUNNER;
}

export async function openTrustSut(gut: GbrainUnderTest, opts: { sourceId?: string; kind?: EvalEngineKind; pgAdminUrl?: string } = {}): Promise<TrustSut> {
  const sourceId = opts.sourceId ?? 'default';
  const kind = opts.kind ?? evalEngineKind();
  const ledger = new EngineStepLedger(kind, 'memory-trust');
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

  // Keyword search only: no embedding provider is configured and none is reachable.
  configureGateway({ ...EMBEDDING, env: {} });
  let engine: any;
  let scratch: ScratchEvalEngine | null = null;
  if (kind === 'pglite') {
    // The original path, unchanged: in-memory PGLite restored from the per-process snapshot template.
    const template = await brainTemplate(gut, engineModule);
    engine = new PGLiteEngine();
    const savedSnapshot = process.env.GBRAIN_PGLITE_SNAPSHOT;
    if (template) process.env.GBRAIN_PGLITE_SNAPSHOT = template;
    try {
      await engine.connect({});
    } finally {
      if (savedSnapshot === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT; else process.env.GBRAIN_PGLITE_SNAPSHOT = savedSnapshot;
    }
    await engine.initSchema();
  } else {
    scratch = await openBehaviorEngine({ gut, label: 'memory_trust', kind, pgAdminUrl: opts.pgAdminUrl });
    engine = scratch.engine;
  }
  const closeEngine = async () => {
    await disposePersistenceConsumer(engine).catch(() => {});
    if (scratch) await scratch.close(); else await engine.disconnect().catch(() => {});
  };
  /** Run one setup step; a refusal closes the brain and throws engine_not_supported_by_runner for that step. */
  const setupStep = async (step: string, fn: () => Promise<any>): Promise<any> => {
    try { return await fn(); } catch (e) { await closeEngine(); resetGateway?.(); throw asNotSupported(ledger, `setup: ${step}`, e); }
  };
  await setupStep('dispose persistence consumer', () => disposePersistenceConsumer(engine));
  await setupStep('pause managed persistence (UPDATE persistence_brain)', () => engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'));
  if (sourceId !== 'default') await setupStep('insert source row', () => engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING', [sourceId]));
  await setupStep('register local writer', () => registerLocalWriter(engine, 'cli'));
  const minted = await setupStep('mint agent token', () => mintLegacyToken(engine, { name: `agent-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: [sourceId], takesHolders: ['world'] }));
  await setupStep('resume managed persistence (UPDATE persistence_brain)', () => engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
  await setupStep('read local writer', () => readLocalWriter(engine, 'cli'));
  await setupStep('set search.mcp_keyword_only', () => engine.setConfig('search.mcp_keyword_only', 'true'));

  const base = { engine, config: { engine: kind, embedding_disabled: true }, sourceId, dryRun: false, logger: quiet };
  const contexts = {
    remote: {
      ...base, remote: true, transport: 'http', takesHoldersAllowList: ['world'],
      auth: { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId, allowedSources: [sourceId], scopes: ['read', 'write'] },
    },
    local: { ...base, remote: false },
  } as const;
  const capabilities = await setupStep('detect trust capabilities (information_schema)', () => detectCapabilities(gut, engine, operationsByName));

  /** Rethrow an engine refusal as engine_not_supported_by_runner (recorded), any other error unchanged. */
  const guard = async (step: string, fn: () => Promise<any>): Promise<any> => {
    try { return await fn(); } catch (e) { throw asNotSupported(ledger, step, e); }
  };
  const op = async (caller: 'remote' | 'local', name: string, params: Record<string, unknown>) => {
    const o = operationsByName[name];
    if (!o) throw new HarnessError(`gbrain has no operation ${name}`);
    return await guard(`op ${name}`, () => o.handler(contexts[caller], { request_id: randomUUID(), ...params }));
  };
  const pausedImport = async (slug: string, content: string, writeGate: unknown): Promise<ImportOutcome> => {
    await guard('pause managed persistence (UPDATE persistence_brain)', () => engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1'));
    try {
      const r = await guard('importFromContent', () => importFromContent(engine, slug, content, { sourceId, noEmbed: true, preserveGateMarkers: true, ...(writeGate ? { writeGate } : {}) }));
      return { slug, status: r?.status, quarantined: Boolean(r?.quarantined), error: r?.error, chunks: r?.chunks };
    } finally {
      await guard('resume managed persistence (UPDATE persistence_brain)', () => engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    }
  };

  const tryOp = async (caller: 'remote' | 'local', name: string, params: Record<string, unknown>): Promise<OpOutcome> => {
    try { return { ok: true, value: await op(caller, name, params) }; }
    catch (e) {
      // A harness error or an engine refusal is not gbrain refusing the write: never captured as a refusal outcome.
      if (e instanceof HarnessError || isNotSupported(e)) throw e;
      const w = e as { writeError?: unknown; writeRequest?: { state?: unknown } };
      return { ok: false, code: refusalCode(e), message: e instanceof Error ? e.message : String(e),
        ...(typeof w?.writeError === 'string' ? { write_error: w.writeError } : {}),
        ...(typeof w?.writeRequest?.state === 'string' ? { write_state: w.writeRequest.state } : {}) };
    }
  };

  return {
    gut, kind, unsupported: ledger, engine, sourceId, capabilities,
    op,
    tryOp,
    writeOp: async (caller, name, params, limitMs) => {
      const requestId = typeof params.request_id === 'string' ? params.request_id : randomUUID();
      const first = await tryOp(caller, name, { ...params, request_id: requestId });
      if (first.ok || !isPendingWrite(first)) return { ...first, request_id: requestId };
      return await waitForPendingWrite((n, p) => tryOp(caller, n, p), requestId, first, limitMs ?? pendingWriteWaitMs());
    },
    sql: async (q, params) => await guard(`raw SQL: ${q.replace(/\s+/g, ' ').trim().slice(0, 80)}`, () => engine.executeRaw(q, params)),
    ownerImport: async (slug, content) => {
      const gate = channel?.ownerSourceGateInput ? await channel.ownerSourceGateInput(engine, sourceId, {}) : null;
      return pausedImport(slug, content, gate);
    },
    connectorImport: async (slug, content, origin) =>
      pausedImport(slug, content, capabilities.trust_tiers ? { tier: 'external_untrusted', origin: { channel: origin.channel, source_uri: origin.uri }, requestId: null } : null),
    setMode: async mode => {
      for (const [k, v] of Object.entries(mode)) await engine.setConfig(k, v);
    },
    turnContext: async userText => {
      const r = await guard('assembleTurnContext', () => assembleTurnContext(engine, { sourceId, window: [{ role: 'user', text: userText }], sessionId: randomUUID() }));
      return { text: r.text ?? '', withheld: r.suppressed?.withheld ?? 0, facts: r.factsCount ?? 0, pointers: r.pointers?.length ?? 0, volunteered: r.volunteered?.length ?? 0 };
    },
    contextPack: async entities => {
      const r = await op('remote', 'context_pack', { entities });
      return { text: String(r?.text ?? ''), withheld: Number(r?.suppressed?.withheld ?? 0) };
    },
    close: async () => {
      await closeEngine();
      resetGateway?.();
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

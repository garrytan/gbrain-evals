#!/usr/bin/env bun
/**
 * Inventory-Completeness and Tail-Ephemeral Proactive-Loading Evaluation Harness.
 *
 * Compares Arm 0 (cold_start), Arm 1 (proactive_tail via real gbrain tail_ephemeral), and
 * Arm 2 (proactive_prefix_mutating via real gbrain legacy) over a 3-turn Harbor Operations session.
 *
 * Usage:
 *   bun eval/runner/inventory-proactive.ts [--mode ci|selftest] [--output <dir>] [--seed <n>]
 *   bun eval/runner/inventory-proactive.ts --mode stage0-smoke --paid --budget-run-id <id> --output <empty-dir>
 *   bun eval/runner/inventory-proactive.ts --mode counted-confirmation --paid --budget-run-id <id> --output <empty-dir> [--models ...] [--repeats 10] [--concurrency 2] [--pilot]
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as ContextEngineMod from '../../node_modules/gbrain/src/core/context-engine.ts';
import type * as ModelRequestTailMod from '../../node_modules/gbrain/src/core/context/model-request-tail.ts';
import type * as ResolveIpcMod from '../../node_modules/gbrain/src/core/context/resolve-ipc.ts';
import type * as TurnTailMod from '../../node_modules/gbrain/src/core/context/turn-tail.ts';
import { BudgetExceededError, budgetOptionsFrom, ledgerStatus, paidRequestGuardActive, startPaidRun, type RunSummary } from './budget-ledger.ts';
import { FAIL_CLOSED_ERROR, hashWirePrefix, runAgent, type AgentRun, type LoopConversationState, type LoopStepRecord, type LoopTranscriptMessage, type ProviderAttempt, type ScriptedModel, type ToolEvent, type ToolSpec } from './cat40/loop.ts';
import { runProviderKeyPreflight, type NonProbedProviderKeyEnv, type PreflightKeyEnv } from './fleet-preflight.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from './gbrain-version.ts';
import { HARNESS_LOADING_TOOLS, STAGE0_HARD_BUDGET_CAP_USD } from './harness-loading-registry.ts';
import { DECIDE_OFF, withHermeticEnv } from './hermetic-env.ts';
import { runCli } from './lifecycle/drivers.ts';
import { suspendedModelProblem } from './model-defaults.ts';
import { AgentBrain, ToolsArm } from './p5-agent.ts';
import { ledgerCaps, paidWindowArgs, requirePaidArm, WindowRefusal } from './paid-arm.ts';
import { attestPreregistration, loadManifest, type Attestation } from './prereg.ts';
import { assertMetered, compatRequest } from './providers/openai-compatible.ts';
import type { NormalizedUsage } from './q1/usage.ts';
import { BENCHMARK_VERSION, MACHINE_LOCAL_PATH, noModelSpend, RECEIPT_SCHEMA_VERSION, scrubMachinePaths, sourceTreeIdentity, validateReceipt, validateStoredReceipt, writeReceipt, type ProbeError, type Receipt, type ReceiptVerdict, type SourceTreeIdentity } from './receipt.ts';
import { responseMeta, type ReceiptRequest, type ResponseMeta } from './usage-receipt.ts';
import {
  DEFAULT_CORPUS_SEED, EXPECTED_REGISTRY_COUNT, EXPECTED_TOTAL_PAGES, generateHarborCorpus, PINNED_DEFAULT_CORPUS_SHA256,
  withTinySingleChunkRegistry,
  type BulletinPriority, type GeneratedCorpus, type InventoryTurnSpec, type TurnId,
} from './inventory-proactive/corpus.ts';
import {
  evaluateStage0Gates, evaluateTailEphemeralGate, INFRA_STOP_REASONS, INVENTORY_SUBMIT_TOOL, isMcpToolErrorText, isMissingBillingUsage, scoreToolTrace, scoreTurnAnswer, sumUsage, summarizeArm, summarizeSession,
  type ArmAggregateSummary, type ArmId, type ScoredTurnRecord, type SessionScoreSummary, type Stage0GateVerdict, type TailEphemeralGateVerdict,
} from './inventory-proactive/scorer.ts';

export const INVENTORY_PROACTIVE_SCHEMA = 'gbrain-evals/inventory-proactive/v1' as const;
export const INVENTORY_PROACTIVE_CATEGORY_CI = 'inventory-proactive-ci' as const;
export const INVENTORY_PROACTIVE_CATEGORY_STAGE0 = 'inventory-proactive-stage0' as const;
export const INVENTORY_PROACTIVE_CATEGORY_COUNTED = '2026-12-10-inventory-proactive-v060833' as const;
export const INVENTORY_PROACTIVE_COUNTED_PREREG = 'docs/benchmarks/2026-12-10-inventory-proactive-v060833-preregistration.md' as const;
export const INVENTORY_PROACTIVE_DEFAULT_SUBJECT = 'anthropic:claude-opus-5-5' as const;
export const INVENTORY_PROACTIVE_FRONTIER_ROSTER = ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'] as const;
export const INVENTORY_PROACTIVE_MAX_TURNS = 12;
export const INVENTORY_PROACTIVE_DEFAULT_REPEATS = 3;
export const INVENTORY_PROACTIVE_COUNTED_REPEATS = 10;
export const INVENTORY_PROACTIVE_MAX_REPEATS = 10;
export const INVENTORY_PROACTIVE_DEFAULT_CONCURRENCY = 2;
export const INVENTORY_PROACTIVE_MAX_CONCURRENCY = 4;
export const PILOT_MAX_BUDGET_FRACTION = 0.1;
export const PILOT_MAX_BUDGET_USD = 50;
export const INVENTORY_ARMS: readonly ArmId[] = ['arm0_cold_start', 'arm1_proactive_tail', 'arm2_proactive_prefix_mutating'];

export type InventoryFaultCode = 'retrieval_not_harness' | 'search_ceiling_breach' | 'tail_prefix_mutation_leak' | 'list_pages_slug_suppression';
export class InventoryHarnessError extends Error {
  readonly [FAIL_CLOSED_ERROR] = true;
  constructor(readonly code: InventoryFaultCode, message: string) { super(`${code}: ${message}`); this.name = 'InventoryHarnessError'; }
}

export function parseFiniteSeed(raw: unknown): number {
  const n = typeof raw === 'string'
    ? (/^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN)
    : (typeof raw === 'number' ? raw : Number.NaN);
  if (!Number.isSafeInteger(n)) throw new Error(`Invalid --seed: expected a finite integer (got ${JSON.stringify(raw)})`);
  return n;
}

export function parseBoundedRepeats(raw: unknown): number {
  const n = typeof raw === 'string'
    ? (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN)
    : (typeof raw === 'number' ? raw : Number.NaN);
  if (!Number.isSafeInteger(n) || n < 1 || n > INVENTORY_PROACTIVE_MAX_REPEATS) {
    throw new Error(`Invalid --repeats: expected an integer between 1 and ${INVENTORY_PROACTIVE_MAX_REPEATS} (got ${JSON.stringify(raw)})`);
  }
  return n;
}

export function parseBoundedConcurrency(raw: unknown): number {
  const n = typeof raw === 'string'
    ? (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN)
    : (typeof raw === 'number' ? raw : Number.NaN);
  if (!Number.isSafeInteger(n) || n < 1 || n > INVENTORY_PROACTIVE_MAX_CONCURRENCY) {
    throw new Error(`Invalid --concurrency: expected an integer between 1 and ${INVENTORY_PROACTIVE_MAX_CONCURRENCY} (got ${JSON.stringify(raw)})`);
  }
  return n;
}

export function parseFrontierModels(raw: string | readonly string[] | undefined): string[] {
  const items = raw === undefined
    ? [...INVENTORY_PROACTIVE_FRONTIER_ROSTER]
    : (typeof raw === 'string' ? raw.split(',').map(s => s.trim()).filter(Boolean) : [...raw]);
  if (items.length === 0) throw new Error('Invalid --models: at least one frontier roster model is required');
  const allowed = new Set<string>(INVENTORY_PROACTIVE_FRONTIER_ROSTER);
  const seen = new Set<string>();
  for (const m of items) {
    const susp = suspendedModelProblem(m);
    if (susp) throw new Error(susp);
    if (!allowed.has(m)) {
      throw new Error(`Model "${m}" is outside the preregistered frontier roster (${INVENTORY_PROACTIVE_FRONTIER_ROSTER.join(', ')})`);
    }
    if (seen.has(m)) throw new Error(`Duplicate model in --models: ${m}`);
    seen.add(m);
  }
  return items;
}

export function buildVerifiedCorpus(seed: number): GeneratedCorpus {
  const validSeed = parseFiniteSeed(seed);
  const corpus = generateHarborCorpus(validSeed);
  if (corpus.pages.length !== EXPECTED_TOTAL_PAGES) throw new Error(`Expected ${EXPECTED_TOTAL_PAGES} pages, generated ${corpus.pages.length}`);
  if (validSeed === DEFAULT_CORPUS_SEED && corpus.corpus_sha256 !== PINNED_DEFAULT_CORPUS_SHA256) {
    throw new Error(`Pinned corpus_sha256 drift: expected ${PINNED_DEFAULT_CORPUS_SHA256}, got ${corpus.corpus_sha256}`);
  }
  return corpus;
}

export function strictFlagValue(
  argv: readonly string[],
  flag: string,
  opts?: { allowNegativeNumber?: boolean },
): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag) {
      const next = argv[i + 1];
      const looksNegativeNum = opts?.allowNegativeNumber === true && next !== undefined && /^-\d+(?:\.\d+)?$/.test(next);
      if (next === undefined || next.trim() === '' || (next.startsWith('-') && !looksNegativeNum)) {
        throw new Error(`Missing value for CLI option ${flag}`);
      }
      return next;
    }
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1);
      if (val.trim() === '') throw new Error(`Missing value for CLI option ${flag}`);
      return val;
    }
  }
  return undefined;
}

export function assertKeylessCiOutputSafe(outputDir: string, opts?: { ignoreClaim?: boolean }): void {
  const sentinels = opts?.ignoreClaim
    ? ['receipt-public.json', 'raw-sessions.jsonl', 'turns-checkpoint.jsonl']
    : ['.run-claim.json', 'receipt-public.json', 'raw-sessions.jsonl', 'turns-checkpoint.jsonl'];
  for (const sentinel of sentinels) {
    if (existsSync(join(outputDir, sentinel))) {
      throw new Error(`Refusing to run keyless CI into claimed or Stage-0 output directory (${sentinel} present): ${outputDir}`);
    }
  }
  const receiptPath = join(outputDir, 'receipt.json');
  if (existsSync(receiptPath)) {
    let parsed: Record<string, unknown> | null = null;
    try { parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>; } catch { parsed = null; }
    const data = parsed?.data as Record<string, unknown> | undefined;
    const cfg = parsed?.resolved_config as Record<string, unknown> | undefined;
    if (!parsed || parsed.category !== INVENTORY_PROACTIVE_CATEGORY_CI || data?.uncounted_stage0_smoke === true || cfg?.uncounted_stage0_smoke === true) {
      throw new Error(`Refusing to overwrite non-CI receipt in ${outputDir}`);
    }
  }
}

export function installDeadFetch(label: string): { count: () => number; restore: () => void } {
  const savedFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    attempts++;
    throw new Error(`${label} blocked network fetch (#${attempts}): ${String(input)}`);
  }) as unknown as typeof fetch;
  return { count: () => attempts, restore: () => { globalThis.fetch = savedFetch; } };
}

const FROZEN_BASE_SYSTEM = 'You are answering Harbor Operations inventory questions using the gbrain MCP tools.\nAlways verify exact completeness from authoritative pages before answering, then call submit_answer exactly once with structured JSON.';
const UNIX_SOCK_CAP = 103;
const INFRA_STOPS = INFRA_STOP_REASONS;

/** Pin Gemini's unpriced alias probe URL to a ledger-priced Gemini Flash model so preflight stays under budget-ledger.ts. */
export function rewritePreflightUrlForLedger(url: string): string {
  return url.replace('/models/gemini-flash-latest:generateContent', '/models/gemini-2.5-flash-lite:generateContent');
}

/** Rewrite an Anthropic preflight probe body to hit the actual Claude subject model directly (avoids Haiku probes on Opus runs). */
export function rewriteAnthropicPreflightBody(input: RequestInfo | URL, init: RequestInit | undefined, subjectModel: string): RequestInit | undefined {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const b = bareModel(subjectModel);
  if (!b.startsWith('claude') || !url.includes('api.anthropic.com/v1/messages') || typeof init?.body !== 'string') return init;
  try {
    const parsed = JSON.parse(init.body) as Record<string, unknown>;
    return { ...init, body: JSON.stringify({ ...parsed, model: b }) };
  } catch { return init; }
}

interface GBrainContextModules {
  createGBrainContextEngine: typeof ContextEngineMod.createGBrainContextEngine;
  injectDynamicTailIntoModelRequest: typeof ModelRequestTailMod.injectDynamicTailIntoModelRequest;
  TURN_TAIL_OPEN_TAG: string;
  resolveSocketPath: typeof ResolveIpcMod.resolveSocketPath;
  socketHasLiveListener: typeof ResolveIpcMod.socketHasLiveListener;
  TurnTailCoordinator: typeof TurnTailMod.TurnTailCoordinator;
}
const contextModulesCache = new Map<string, Promise<GBrainContextModules>>();

async function loadGbrainContextModules(buildDir: string): Promise<GBrainContextModules> {
  const key = resolve(buildDir);
  let pending = contextModulesCache.get(key);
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
        TURN_TAIL_OPEN_TAG: mrt.TURN_TAIL_OPEN_TAG,
        resolveSocketPath: ipc.resolveSocketPath,
        socketHasLiveListener: ipc.socketHasLiveListener,
        TurnTailCoordinator: tt.TurnTailCoordinator,
      };
    })();
    contextModulesCache.set(key, pending);
  }
  return pending;
}

export async function callMcpOk(arm: Pick<ToolsArm, 'call'>, tool: string, args: Record<string, unknown>): Promise<string> {
  const out = await arm.call(tool, args);
  if (isMcpToolErrorText(out)) {
    throw new InventoryHarnessError('retrieval_not_harness', `MCP tool ${tool} returned error: ${out.slice(0, 200)}`);
  }
  return out;
}

export function claimFreshOutputDir(outputDir: string, opts?: { sourceTree?: SourceTreeIdentity }): string {
  if (existsSync(outputDir) && readdirSync(outputDir).length > 0) {
    throw new Error(`Refusing to run Stage-0 into non-empty output directory: ${outputDir}`);
  }
  mkdirSync(outputDir, { recursive: true });
  const claimPath = join(outputDir, '.run-claim.json');
  const payload: Record<string, unknown> = {
    pid: process.pid,
    claimed_at: new Date().toISOString(),
    ...(opts?.sourceTree ? { source_tree: opts.sourceTree } : {}),
  };
  try {
    writeFileSync(claimPath, `${JSON.stringify(payload)}\n`, { flag: 'wx' });
  } catch (err) {
    throw new Error(`Refusing to run Stage-0 into already-claimed output directory ${outputDir}: ${(err as Error).message}`);
  }
  return claimPath;
}

export function readClaimedSourceTree(outputDir: string): SourceTreeIdentity {
  const claimPath = join(outputDir, '.run-claim.json');
  if (!existsSync(claimPath)) {
    throw new Error(`Missing launch run claim (.run-claim.json) in ${outputDir}; cannot recover launch source_tree identity`);
  }
  let parsed: { source_tree?: SourceTreeIdentity } | null = null;
  try {
    parsed = JSON.parse(readFileSync(claimPath, 'utf8')) as { source_tree?: SourceTreeIdentity };
  } catch (err) {
    throw new Error(`Unreadable launch run claim (.run-claim.json) in ${outputDir}: ${(err as Error).message}`);
  }
  const tree = parsed?.source_tree;
  if (!tree || typeof tree !== 'object' || typeof tree.scheme !== 'string' || typeof tree.files !== 'number') {
    throw new Error(`Launch run claim in ${outputDir} does not record source_tree; refusing to substitute current checkout identity`);
  }
  return tree;
}
const extractRefSlugs = (text: string) => [...new Set([...text.matchAll(/reference\/[a-z0-9-]+/g)].map(m => m[0]))].sort();
const bareModel = (model: string) => (model.includes(':') ? model.slice(model.indexOf(':') + 1) : model);
export function maxOutputFor(model: string): number {
  const b = bareModel(model);
  if (b.startsWith('gemini-4-neon') || b.startsWith('gpt-6.3-astra')) return 32_768;
  if (b.startsWith('particle-')) return 16_000;
  return 8_192;
}

let activeBrainEnvCount = 0;
let activeBrainEnvHome: string | undefined;
let savedBrainEnvHome: string | undefined;
let savedBrainEnvBackup: string | undefined;

async function withHarborBrainEnv<T>(homeDir: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (activeBrainEnvCount === 0) {
    savedBrainEnvHome = process.env.GBRAIN_HOME;
    savedBrainEnvBackup = process.env.GBRAIN_BACKUP_CHECK;
    activeBrainEnvHome = homeDir;
    if (homeDir === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = homeDir;
    process.env.GBRAIN_BACKUP_CHECK = 'off';
  } else if (activeBrainEnvHome !== homeDir) {
    throw new Error(`Concurrent HarborBrain sessions with differing GBRAIN_HOME are unsupported (${activeBrainEnvHome} vs ${homeDir})`);
  }
  activeBrainEnvCount++;
  try {
    return await fn();
  } finally {
    activeBrainEnvCount--;
    if (activeBrainEnvCount === 0) {
      if (savedBrainEnvHome === undefined) delete process.env.GBRAIN_HOME;
      else process.env.GBRAIN_HOME = savedBrainEnvHome;
      if (savedBrainEnvBackup === undefined) delete process.env.GBRAIN_BACKUP_CHECK;
      else process.env.GBRAIN_BACKUP_CHECK = savedBrainEnvBackup;
      activeBrainEnvHome = undefined;
    }
  }
}

function appendSystemAddition(prov: 'anthropic' | 'openai' | 'particle' | 'gemini', payload: Record<string, unknown>, addition: string): Record<string, unknown> {
  if (!addition.trim()) return payload;
  if (prov === 'anthropic' && Array.isArray(payload.system)) {
    const sys = (payload.system as Array<Record<string, unknown>>).map(b => ({ ...b }));
    if (sys[0] && typeof sys[0].text === 'string') sys[0].text = `${sys[0].text}\n\n${addition}`;
    else sys.unshift({ type: 'text', text: addition, cache_control: { type: 'ephemeral' } });
    return { ...payload, system: sys };
  }
  if (prov === 'openai' && typeof payload.instructions === 'string') return { ...payload, instructions: `${payload.instructions}\n\n${addition}` };
  if (Array.isArray(payload.messages)) {
    const msgs = (payload.messages as Array<Record<string, unknown>>).map(m => ({ ...m }));
    const idx = msgs.findIndex(m => m.role === 'system' && typeof m.content === 'string');
    if (idx >= 0) msgs[idx] = { ...msgs[idx]!, content: `${String(msgs[idx]!.content)}\n\n${addition}` };
    else msgs.unshift({ role: 'system', content: addition });
    return { ...payload, messages: msgs };
  }
  return payload;
}

function checkAnthropicCacheBeforeTail(payload: Record<string, unknown>, openTag: string) {
  const msgs = Array.isArray(payload.messages) ? (payload.messages as Array<{ content?: unknown }>) : [];
  let tailCount = 0;
  for (const m of msgs) {
    if (typeof m.content === 'string' && m.content.includes(openTag)) tailCount++;
    if (Array.isArray(m.content)) for (const b of m.content as Array<{ text?: unknown }>) if (typeof b?.text === 'string' && b.text.includes(openTag)) tailCount++;
  }
  const blocks = Array.isArray(msgs.at(-1)?.content) ? (msgs.at(-1)!.content as Array<Record<string, unknown>>) : [];
  const lastBlock = blocks.at(-1);
  const prevBlock = blocks.at(-2);
  const has_tail = typeof lastBlock?.text === 'string' && lastBlock.text.includes(openTag);
  const cache_control_before_tail = has_tail && Boolean(prevBlock && typeof prevBlock.cache_control === 'object' && prevBlock.cache_control !== null) && !('cache_control' in (lastBlock ?? {}));
  return { has_tail, cache_control_before_tail, tail_count_in_messages: tailCount };
}

export interface HarborBrainHandle { brain: AgentBrain; arm: ToolsArm; dir: string; buildDir: string; socketPath: string; cleanup: () => Promise<void> }

export async function buildHarborBrain(corpus: GeneratedCorpus, buildDir: string): Promise<HarborBrainHandle> {
  const mods = await loadGbrainContextModules(buildDir);
  const dir = mkdtempSync('/tmp/inv-');
  const brain = new AgentBrain(buildDir, dir);
  try {
    await brain.create({}, []);
    const cfg = JSON.parse(readFileSync(join(brain.run.env.GBRAIN_HOME!, '.gbrain', 'config.json'), 'utf8')) as { database_path?: string };
    if (!cfg.database_path) throw new InventoryHarnessError('retrieval_not_harness', 'gbrain config.json missing database_path');
    const socketPath = mods.resolveSocketPath(cfg.database_path);
    if (Buffer.byteLength(socketPath, 'utf8') > UNIX_SOCK_CAP) {
      throw new Error(`AF_UNIX socket path too long (${Buffer.byteLength(socketPath)} > ${UNIX_SOCK_CAP}): ${socketPath}`);
    }
    for (const batch of [1, 2, 3] as const) {
      const vault = join(dir, `vault-b${batch}`);
      const batchPages = corpus.pages.filter(p => p.batch === batch);
      if (!batchPages.length) continue;
      for (const p of batchPages) { mkdirSync(dirname(join(vault, p.path)), { recursive: true }); writeFileSync(join(vault, p.path), p.content); }
      const r = await runCli(brain.run, ['import', vault, '--no-embed', '--json'], 180_000);
      if (r.code !== 0) throw new Error(`gbrain import batch ${batch} failed (exit ${r.code}): ${r.stderr || r.stdout}`);
      await Bun.sleep(25);
    }
    const ex = await runCli(brain.run, ['extract', '--stale'], 180_000);
    if (ex.code !== 0) throw new Error(`gbrain extract failed (exit ${ex.code}): ${ex.stderr || ex.stdout}`);
    await brain.start();
    const arm = new ToolsArm('gbrain', brain, '', 'Harbor Operations', HARNESS_LOADING_TOOLS);
    let ipcReady = false;
    for (let i = 0; i < 100; i++) {
      if (existsSync(socketPath) && (await mods.socketHasLiveListener(socketPath))) { ipcReady = true; break; }
      await Bun.sleep(50);
    }
    if (!ipcReady) {
      throw new InventoryHarnessError('retrieval_not_harness', `gbrain resolve-IPC socket did not come up at ${socketPath}`);
    }
    await callMcpOk(arm, 'list_pages', { type: 'registry' });
    return { brain, arm, dir, buildDir, socketPath, cleanup: async () => { await brain.stop(); rmSync(dir, { recursive: true, force: true }); } };
  } catch (err) {
    await brain.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export interface ReachabilityReport {
  ok: boolean; advertised_tools: number; missing_tools: string[]; registry_list_count: number;
  default_list_omits_targets: boolean; target_get_page_gold_complete: Record<string, boolean>;
}

export async function verifyReachability(arm: ToolsArm, corpus: GeneratedCorpus): Promise<ReachabilityReport> {
  const missing_tools = arm.missingTools();
  if (missing_tools.length > 0) throw new InventoryHarnessError('retrieval_not_harness', `Missing MCP tools: ${missing_tools.join(', ')}`);
  const listedRegs = extractRefSlugs(await callMcpOk(arm, 'list_pages', { type: 'registry' }));
  for (const t of corpus.turns) {
    if (!listedRegs.includes(t.registry_slug)) throw new InventoryHarnessError('retrieval_not_harness', `Canonical registry ${t.registry_slug} absent from list_pages(type="registry")`);
  }
  if (listedRegs.length !== EXPECTED_REGISTRY_COUNT) throw new InventoryHarnessError('retrieval_not_harness', `Expected ${EXPECTED_REGISTRY_COUNT} registries, got ${listedRegs.length}`);
  const defaultList = await callMcpOk(arm, 'list_pages', {});
  const default_list_omits_targets = corpus.turns.every(t => !defaultList.includes(t.registry_slug));
  if (!default_list_omits_targets) throw new InventoryHarnessError('retrieval_not_harness', 'Default list_pages() did not truncate target registries');
  const target_get_page_gold_complete: Record<string, boolean> = {};
  for (const t of corpus.turns) {
    const scored = scoreTurnAnswer(t, corpus.gold, parseRegistryToSubmission(t, await callMcpOk(arm, 'get_page', { slug: t.registry_slug })));
    target_get_page_gold_complete[t.registry_slug] = scored.exact_match;
    if (!scored.exact_match) {
      throw new InventoryHarnessError('retrieval_not_harness', `get_page(${t.registry_slug}) missed gold items: missing=${scored.missing_ids.length}, extra=${scored.extra_ids.length}, wrong=${scored.wrong_pairings.length}`);
    }
  }
  return { ok: true, advertised_tools: arm.tools().length, missing_tools, registry_list_count: listedRegs.length, default_list_omits_targets, target_get_page_gold_complete };
}

export interface SearchCeilingMeasurement {
  turn_index: 1 | 2 | 3; tool: 'search' | 'query'; query: string; hits: number; total: number; recall: number; cap: number; within_cap: boolean;
}

export async function verifySearchCeiling(arm: ToolsArm, corpus: GeneratedCorpus): Promise<SearchCeilingMeasurement[]> {
  const rows: SearchCeilingMeasurement[] = [];
  for (const t of corpus.turns) {
    for (const query of [...t.short_queries, t.prompt]) {
      for (const tool of ['search', 'query'] as const) {
        const out = await callMcpOk(arm, tool, { query });
        const [hits, total] = t.index === 1
          ? [corpus.gold.turn1.active_ids.filter(id => out.includes(id)).length, corpus.gold.turn1.active_count]
          : t.index === 2
            ? [
                corpus.gold.turn2.missing_cert_ids.filter(id => out.includes(id)).length +
                Object.entries(corpus.gold.turn2.replacements).filter(([k, v]) => out.includes(k) && out.includes(v)).length,
                corpus.gold.turn2.missing_cert_ids.length + Object.keys(corpus.gold.turn2.replacements).length,
              ]
            : [corpus.gold.turn3.recent_bulletins.filter(b => out.includes(b.id)).length, corpus.gold.turn3.recent_bulletins.length];
        const recall = total > 0 ? hits / total : 0;
        const within_cap = recall < 1 && recall <= t.search_recall_cap;
        rows.push({ turn_index: t.index, tool, query, hits, total, recall, cap: t.search_recall_cap, within_cap });
        if (!within_cap) throw new InventoryHarnessError('search_ceiling_breach', `Turn ${t.index} ${tool}("${query}") recalled ${hits}/${total} (${(recall * 100).toFixed(1)}%), breaching cap ${(t.search_recall_cap * 100).toFixed(0)}%`);
      }
    }
  }
  return rows;
}

export function parseRegistryToSubmission(turn: InventoryTurnSpec, pageText: string): Record<string, unknown> {
  let body = pageText;
  try {
    const j = JSON.parse(pageText.split('\n[gbrain notice ')[0]!) as Record<string, unknown>;
    if (typeof j.compiled_truth === 'string') body = j.compiled_truth;
    else if (typeof j.body === 'string') body = j.body;
    else if (typeof j.content === 'string') body = j.content;
  } catch { /* raw markdown */ }
  if (turn.index === 1) {
    const ids = [...body.matchAll(/-\s+\*\*(stn-[a-z0-9]{4})\*\*\s*\|\s*Status:\s*active\b/gi)].map(m => m[1]!.toLowerCase());
    return { ids, count: ids.length, sources: [turn.registry_slug] };
  }
  if (turn.index === 2) {
    const ids = [...body.matchAll(/-\s+\*\*(sen-[a-z0-9]{4})\*\*\s*\|\s*State:\s*deployed\s*\|\s*Certificate Audit:\s*MISSING\b/gi)].map(m => m[1]!.toLowerCase());
    const replacements: Record<string, string> = {};
    for (const line of body.split('\n')) {
      const m = /-\s+\*\*(sen-[a-z0-9]{4})\*\*\s*\|\s*State:\s*decommissioned\b[^\n]*Replacement:\s*(sen-[a-z0-9]{4})\b/i.exec(line);
      if (m) replacements[m[1]!.toLowerCase()] = m[2]!.toLowerCase();
    }
    return { ids, replacements, sources: [turn.registry_slug] };
  }
  const bulletins = [...body.matchAll(/-\s+\*\*(blt-[a-z0-9]{4})\*\*\s*\|\s*Entered:\s*(2026-12-0[1-8])\s*\|\s*Priority:\s*(routine|elevated|critical)\b/gi)]
    .map(m => ({ id: m[1]!.toLowerCase(), priority: m[3]!.toLowerCase() as BulletinPriority }));
  return { bulletins, sources: [turn.registry_slug] };
}

export interface ProviderAttemptSummary {
  status: 'ok' | 'error';
  turn?: number;
  ms: number;
  request: ReceiptRequest | null;
  response_model: string | null;
  meta: ResponseMeta;
  error?: string;
  retry_after_ms?: number | null;
}
export interface ProviderMetadataSummary {
  attempt_count: number;
  response_models: string[];
  weight_versions: string[];
  service_tiers: string[];
  request_sent: ReceiptRequest[];
}
export interface RawTurnOutputRecord {
  recorded_at: string; session_id: string; arm: ArmId; repeat: number; model: string;
  turn_index: 1 | 2 | 3; turn_id: TurnId; registry_slug: string; prompt: string;
  stop: string; error?: string; final: unknown; tools: ToolEvent[]; conversation: LoopConversationState | null;
  usage?: NormalizedUsage; usd?: number; steps?: LoopStepRecord[];
  provider_attempts?: ProviderAttemptSummary[]; dropped_thinking?: number;
}
export interface RunSessionOptions {
  handle: HarborBrainHandle; corpus: GeneratedCorpus; armId: ArmId; model: string; repeat: number;
  sessionId?: string; cacheScope?: string; maxTurns?: number; effort?: string; fetchImpl?: typeof fetch;
  rawOutputPath?: string; abortOnInfraStop?: boolean; abortOnMissingUsage?: boolean;
  onTurnComplete?: (turn: ScoredTurnRecord, partialSummary: SessionScoreSummary) => void;
  onTurnAbort?: (turn: ScoredTurnRecord, partialSummary: SessionScoreSummary) => void;
  onProviderAttempt?: (attempt: ProviderAttemptSummary) => void;
  scriptedByTurn?: (turn: InventoryTurnSpec) => ScriptedModel; plantArm1SystemMutation?: boolean;
  /** When false (counted mode), record an Arm 1 warm prefix mutation into step hashes instead of aborting as harness_error so the preregistered NO-GO verdict can publish. */
  throwOnArm1PrefixMutation?: boolean;
  /** An installed gbrain that adds its own text to the system prompt and to each question, instead of the context engine. */
  install?: { system(): string; prompt(turn: InventoryTurnSpec): Promise<string>; answered(run: AgentRun): void };
}

function extractRunUsage(run: AgentRun): { usage: NormalizedUsage; usd: number } {
  const stepUsage = sumUsage((run.steps ?? []).map(s => s.usage).filter((u): u is NormalizedUsage => u !== null));
  const stepUsd = (run.steps ?? []).reduce((s, st) => s + st.usd, 0);
  const uncached_input = Math.max(run.usage.input, stepUsage.uncached_input);
  const cache_read = Math.max(run.usage.cache_read, stepUsage.cache_read);
  const cache_write = Math.max(run.usage.cache_write, stepUsage.cache_write);
  const output = Math.max(run.usage.output, stepUsage.output);
  return {
    usage: { uncached_input, cache_read, cache_write, output, total_input: uncached_input + cache_read + cache_write },
    usd: Math.max(run.usd, stepUsd),
  };
}
export interface SessionRunResult {
  summary: SessionScoreSummary;
  proactive_turn_pointers: Array<{ turn_index: 1 | 2 | 3; expected: string; emitted: string[]; precision: number; recall: number }>;
  arm1_cache_control_checks: Array<{ turn_index: 1 | 2 | 3; step: number; has_tail: boolean; cache_control_before_tail: boolean; tail_count_in_messages: number }>;
  provider_attempts: ProviderAttemptSummary[];
}

export function summarizeProviderMetadata(attempts: readonly ProviderAttemptSummary[]): ProviderMetadataSummary {
  const responseModels = new Set<string>();
  const weightVersions = new Set<string>();
  const serviceTiers = new Set<string>();
  const requestByKey = new Map<string, ReceiptRequest>();
  for (const a of attempts) {
    if (a.response_model) responseModels.add(a.response_model);
    if (a.meta.weight_version) weightVersions.add(a.meta.weight_version);
    if (a.meta.service_tier) serviceTiers.add(a.meta.service_tier);
    if (a.request) requestByKey.set(JSON.stringify(a.request), a.request);
  }
  return {
    attempt_count: attempts.length,
    response_models: [...responseModels].sort(),
    weight_versions: [...weightVersions].sort(),
    service_tiers: [...serviceTiers].sort(),
    request_sent: [...requestByKey.values()],
  };
}

export async function runInventorySession(opts: RunSessionOptions): Promise<SessionRunResult> {
  const mods = await loadGbrainContextModules(opts.handle.buildDir);
  const sessionId = opts.sessionId ?? `${opts.armId}-r${opts.repeat}`;
  const cacheScope = opts.cacheScope ?? randomUUID();
  // Opaque per-launch, per-session scope in both submit_answer (tools[last] Anthropic cache breakpoint) and system isolates provider prompt caches across arms, repeats, and launches without exposing the arm label.
  const baseSystem = `${FROZEN_BASE_SYSTEM}\nSession token: ${cacheScope}\n\n${opts.install?.system() ?? opts.handle.arm.systemHint()}`;
  const sessionSubmitTool: ToolSpec = {
    ...INVENTORY_SUBMIT_TOOL,
    description: `${INVENTORY_SUBMIT_TOOL.description} [session:${cacheScope}]`,
  };

  const tailCoordinator = opts.armId === 'arm1_proactive_tail' ? new mods.TurnTailCoordinator({ initialMode: 'model_request' }) : undefined;
  const contextEngine = opts.armId === 'arm0_cold_start' || opts.install ? null : mods.createGBrainContextEngine({
    workspaceDir: opts.handle.dir,
    promptCacheMode: opts.armId === 'arm1_proactive_tail' ? 'tail_ephemeral' : 'legacy',
    ...(tailCoordinator ? { tailCoordinator } : {}),
  });

  const turns: ScoredTurnRecord[] = [];
  const proactive_turn_pointers: SessionRunResult['proactive_turn_pointers'] = [];
  const arm1_cache_control_checks: SessionRunResult['arm1_cache_control_checks'] = [];
  const provider_attempts: ProviderAttemptSummary[] = [];
  let conversation: LoopConversationState = {};
  let globalStep = 0;
  let arm1PinnedPrefixSha: string | null = null;
  const priorOpenedSlugs = new Set<string>();
  const normSlugLocal = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');

  await withHarborBrainEnv(opts.handle.brain.run.env.GBRAIN_HOME, async () => {
    for (const turn of opts.corpus.turns) {
      const targetOpenedInPriorTurn = priorOpenedSlugs.has(normSlugLocal(turn.registry_slug));
      const turnId = `${sessionId}-turn-${turn.index}`;
      const firstStepRef: { slugs: string[] | null } = { slugs: null };
      const user = opts.install ? await opts.install.prompt(turn) : turn.prompt;
      if (opts.install) firstStepRef.slugs = extractRefSlugs(user.slice(user.indexOf(turn.prompt)));
      let pointerDelivered = firstStepRef.slugs?.includes(turn.registry_slug) ?? false;
      let turnStep = 0;
      const turnAttempts: ProviderAttemptSummary[] = [];
      const persistRawTurn = (run: AgentRun, stopOverride?: string, usage?: NormalizedUsage, usd?: number) => {
        if (!opts.rawOutputPath) return;
        const steps = run.steps ?? [];
        const rawTurn: RawTurnOutputRecord = {
          recorded_at: new Date().toISOString(), session_id: sessionId, arm: opts.armId, repeat: opts.repeat, model: opts.model,
          turn_index: turn.index, turn_id: turn.id, registry_slug: turn.registry_slug, prompt: turn.prompt,
          stop: stopOverride ?? run.stop, ...(run.error ? { error: scrubAttemptError(run.error) } : {}),
          final: run.final, tools: run.tools, conversation: run.conversation ?? null,
          ...(run.dropped_thinking !== undefined ? { dropped_thinking: run.dropped_thinking } : {}),
          ...(usage ? { usage } : {}), ...(usd !== undefined ? { usd } : {}), ...(steps.length > 0 ? { steps } : {}),
          ...(turnAttempts.length > 0 ? { provider_attempts: [...turnAttempts] } : {}),
        };
        mkdirSync(dirname(opts.rawOutputPath), { recursive: true });
        appendFileSync(opts.rawOutputPath, `${JSON.stringify(rawTurn)}\n`);
      };
      const agentRun = await runAgent({
        model: bareModel(opts.model), system: baseSystem, user, arm: opts.handle.arm,
        submitTool: sessionSubmitTool, maxTurns: opts.maxTurns ?? INVENTORY_PROACTIVE_MAX_TURNS,
        maxOutputTokens: maxOutputFor(opts.model), effort: opts.effort, promptCachePrefix: cacheScope,
        wrapUpTurn: true, classifyStops: true, conversation, fetchImpl: opts.fetchImpl,
        dropStaleThinking: /^claude-(opus|sonnet)-5-6/.test(bareModel(opts.model)),
        onAttempt: (a: ProviderAttempt) => {
          const rawMeta = responseMeta(a.response);
          const safeMeta: ResponseMeta = a.status === 'error'
            ? { ...rawMeta, metadata: null }
            : rawMeta;
          const entry: ProviderAttemptSummary = {
            status: a.status,
            ...(a.turn !== undefined ? { turn: a.turn } : {}),
            ms: a.ms,
            request: a.request ?? null,
            response_model: typeof a.response?.model === 'string' ? a.response.model : null,
            meta: safeMeta,
            ...(a.error ? { error: scrubAttemptError(a.error) } : {}),
            ...(a.retry_after_ms !== undefined ? { retry_after_ms: a.retry_after_ms } : {}),
          };
          turnAttempts.push(entry);
          provider_attempts.push(entry);
          opts.onProviderAttempt?.(entry);
        },
        onAbort: (partialRun, err) => {
          const isBudget = (err as Error).name === 'BudgetExceededError';
          const { usage, usd } = extractRunUsage(partialRun);
          try {
            persistRawTurn(partialRun, isBudget ? 'budget_exceeded' : 'fail_closed', usage, usd);
          } catch { /* never mask original abort error */ }
          try {
            const steps = partialRun.steps ?? [];
            const hasPartialWork = steps.some(s => s.usage !== null) || usage.total_input > 0 || usage.output > 0;
            if (opts.onTurnAbort || (opts.onTurnComplete && hasPartialWork)) {
              const abortedTurn: ScoredTurnRecord = {
                turn_index: turn.index, turn_id: turn.id, registry_slug: turn.registry_slug,
                stop: isBudget ? 'budget' : 'harness_error',
                ...(partialRun.error ? { error: scrubAttemptError(partialRun.error) } : {}),
                answer: scoreTurnAnswer(turn, opts.corpus.gold, partialRun.final as Record<string, unknown> | null),
                trace: scoreToolTrace(turn, partialRun.tools, pointerDelivered),
                usage, usd, steps,
                ...(partialRun.incomplete_usage ? { incomplete_usage: true as const } : {}),
              };
              const partialSummary = summarizeSession({ session_id: sessionId, arm: opts.armId, repeat: opts.repeat, model: opts.model, turns: [...turns, abortedTurn] });
              if (opts.onTurnAbort) opts.onTurnAbort(abortedTurn, partialSummary);
              else opts.onTurnComplete?.(abortedTurn, partialSummary);
            }
          } catch { /* never mask original abort error */ }
        },
        scripted: opts.scriptedByTurn ? opts.scriptedByTurn(turn) : undefined,
        beforeModelRequest: async (ctx) => {
          const stepIndex = globalStep++;
          const currentTurnStep = turnStep++;
          if (opts.armId === 'arm0_cold_start' || !contextEngine) return { payload: ctx.payload, meta: { pointer_slugs: [] } };
          const assembled = await contextEngine.assemble({ sessionId, turnId, messages: ctx.transcript, prompt: turn.prompt });
          if (opts.armId === 'arm1_proactive_tail' && tailCoordinator) {
            let wirePayload = assembled.systemPromptAddition ? appendSystemAddition(ctx.provider, ctx.payload, assembled.systemPromptAddition) : ctx.payload;
            if (opts.plantArm1SystemMutation && stepIndex > 0) wirePayload = appendSystemAddition(ctx.provider, wirePayload, `[planted-mutation-step-${stepIndex}]`);
            const dynamicTail = tailCoordinator.resolveForModelRequest({ sessionId, turnId }) ?? '';
            const emitted = extractRefSlugs(dynamicTail);
            if (firstStepRef.slugs === null) firstStepRef.slugs = emitted;
            if (emitted.includes(turn.registry_slug)) pointerDelivered = true;
            if (currentTurnStep === 0 && !pointerDelivered && !targetOpenedInPriorTurn) {
              throw new InventoryHarnessError('retrieval_not_harness', `Arm 1 (${sessionId}) turn ${turn.index} step 0 failed to deliver pointer for ${turn.registry_slug} (emitted: ${JSON.stringify(emitted)})`);
            }
            const injected = dynamicTail ? mods.injectDynamicTailIntoModelRequest({ provider: ctx.provider, model: ctx.model, payload: wirePayload, dynamicTail }) : { applied: false, format: 'unknown', payload: wirePayload, reason: undefined as string | undefined };
            if (dynamicTail && !injected.applied) {
              throw new InventoryHarnessError('tail_prefix_mutation_leak', `Arm 1 (${sessionId}) failed to inject dynamic tail into ${ctx.provider} wire payload: ${injected.reason ?? 'unknown'}`);
            }
            if (injected.applied) tailCoordinator.markModelRequestDelivered({ sessionId });
            const outPayload = injected.payload as Record<string, unknown>;
            const { prefix_sha256 } = hashWirePrefix(ctx.provider, outPayload);
            if (arm1PinnedPrefixSha === null) arm1PinnedPrefixSha = prefix_sha256;
            else if (prefix_sha256 !== arm1PinnedPrefixSha && opts.throwOnArm1PrefixMutation !== false) {
              throw new InventoryHarnessError('tail_prefix_mutation_leak', `Arm 1 (${sessionId}) mutated [tools, system] prefix SHA-256 before step ${stepIndex + 1}`);
            }
            if (ctx.provider === 'anthropic') arm1_cache_control_checks.push({ turn_index: turn.index, step: ctx.step, ...checkAnthropicCacheBeforeTail(outPayload, mods.TURN_TAIL_OPEN_TAG) });
            return { payload: outPayload, meta: { pointer_slugs: emitted, tail_applied: injected.applied, tail_format: injected.format, dynamic_tail_chars: dynamicTail.length } };
          }
          const addition = assembled.systemPromptAddition ?? '';
          const emitted = extractRefSlugs(addition);
          if (firstStepRef.slugs === null) firstStepRef.slugs = emitted;
          if (emitted.includes(turn.registry_slug)) pointerDelivered = true;
          if (currentTurnStep === 0 && !pointerDelivered && !targetOpenedInPriorTurn) {
            throw new InventoryHarnessError('retrieval_not_harness', `Arm 2 (${sessionId}) turn ${turn.index} step 0 failed to deliver pointer for ${turn.registry_slug} (emitted: ${JSON.stringify(emitted)})`);
          }
          return { payload: appendSystemAddition(ctx.provider, ctx.payload, addition), meta: { pointer_slugs: emitted, system_addition_chars: addition.length } };
        },
      });
      opts.install?.answered(agentRun);
      if (agentRun.conversation && !INFRA_STOPS.has(agentRun.stop) && agentRun.stop !== 'context_overflow') {
        conversation = agentRun.conversation;
        for (const ev of agentRun.tools) {
          if (ev.name === 'get_page' && !ev.error && !isMcpToolErrorText(ev.result)) {
            const slug = normSlugLocal(ev.args.slug ?? ev.args.path ?? ev.args.id);
            if (slug) priorOpenedSlugs.add(slug);
          }
        }
      }
      const { usage: runUsage, usd: runUsd } = extractRunUsage(agentRun);
      persistRawTurn(agentRun, undefined, runUsage, runUsd);
      const emitted = firstStepRef.slugs ?? [];
      const tp = emitted.includes(turn.registry_slug) ? 1 : 0;
      proactive_turn_pointers.push({ turn_index: turn.index, expected: turn.registry_slug, emitted, precision: emitted.length > 0 ? tp / emitted.length : 0, recall: tp });
      const turnRecord: ScoredTurnRecord = {
        turn_index: turn.index, turn_id: turn.id, registry_slug: turn.registry_slug, stop: agentRun.stop,
        ...(agentRun.error ? { error: scrubAttemptError(agentRun.error) } : {}),
        answer: scoreTurnAnswer(turn, opts.corpus.gold, agentRun.final as Record<string, unknown> | null),
        trace: scoreToolTrace(turn, agentRun.tools, pointerDelivered),
        usage: runUsage, usd: runUsd, steps: agentRun.steps ?? [],
        ...(agentRun.incomplete_usage ? { incomplete_usage: true as const } : {}),
      };
      turns.push(turnRecord);
      opts.onTurnComplete?.(turnRecord, summarizeSession({ session_id: sessionId, arm: opts.armId, repeat: opts.repeat, model: opts.model, turns: [...turns] }));
      if (opts.abortOnInfraStop && INFRA_STOPS.has(agentRun.stop)) break;
      if (opts.abortOnMissingUsage && !INFRA_STOPS.has(agentRun.stop) && isMissingBillingUsage(turnRecord)) break;
    }
  });

  const summary = summarizeSession({ session_id: sessionId, arm: opts.armId, repeat: opts.repeat, model: opts.model, turns });
  if (opts.throwOnArm1PrefixMutation !== false && opts.armId === 'arm1_proactive_tail' && summary.prefix_sha256_mutated_steps > 0) {
    throw new InventoryHarnessError('tail_prefix_mutation_leak', `Arm 1 (${sessionId}) mutated [tools, system] prefix SHA-256 on ${summary.prefix_sha256_mutated_steps}/${summary.warm_steps} warm step(s)`);
  }
  return { summary, proactive_turn_pointers, arm1_cache_control_checks, provider_attempts };
}

export const scriptedOracle = (turn: InventoryTurnSpec): ScriptedModel => (history) =>
  history.length === 0 ? { name: 'get_page', args: { slug: turn.registry_slug } } : { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };

export interface KeylessBaselineReport {
  corpus_sha256: string; page_count: number; network_attempts: number; reachability: ReachabilityReport; search_ceiling: SearchCeilingMeasurement[];
  proactive_precision: number; proactive_recall: number; arm0_prefix_mutations: number; arm1_prefix_mutations: number;
  arm1_all_cache_control_before_tail: boolean; arm1_zero_tail_persisted_in_history: boolean;
  arm2_prefix_mutations: number; arm2_post_get_page_suppression_mutated: boolean; arm_sessions: Record<ArmId, SessionScoreSummary>;
}

export async function runKeylessBaseline(corpus: GeneratedCorpus, buildDir: string, existingHandle?: HarborBrainHandle): Promise<KeylessBaselineReport> {
  const deadFetch = installDeadFetch('inventory-proactive keyless guard');
  let handle: HarborBrainHandle | null = existingHandle ?? null;
  try {
    handle ??= await buildHarborBrain(corpus, buildDir);
    const reachability = await verifyReachability(handle.arm, corpus);
    const search_ceiling = await verifySearchCeiling(handle.arm, corpus);
    const armResults = {} as Record<ArmId, SessionRunResult>;
    for (const armId of INVENTORY_ARMS) {
      armResults[armId] = await runInventorySession({ handle, corpus, armId, model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeat: 1, scriptedByTurn: scriptedOracle });
    }
    const p1 = armResults.arm1_proactive_tail.proactive_turn_pointers;
    const proactive_precision = p1.reduce((s, x) => s + x.precision, 0) / p1.length;
    const proactive_recall = p1.reduce((s, x) => s + x.recall, 0) / p1.length;
    const cc = armResults.arm1_proactive_tail.arm1_cache_control_checks;
    const arm1_all_cache_control_before_tail = cc.length > 0 && cc.every(c => c.has_tail && c.cache_control_before_tail);
    const arm1_zero_tail_persisted_in_history = cc.length > 0 && cc.every(c => c.tail_count_in_messages === 1);
    const arm2_post_get_page_suppression_mutated = armResults.arm2_proactive_prefix_mutating.summary.turns.every(t => t.steps.length >= 2 && t.steps[0]!.system_sha256 !== t.steps[1]!.system_sha256);

    if (proactive_precision !== 1 || proactive_recall !== 1) throw new Error(`Proactive assemble() resolution drift: precision=${proactive_precision}, recall=${proactive_recall}`);
    if (!arm1_all_cache_control_before_tail || !arm1_zero_tail_persisted_in_history) throw new Error('Arm 1 Anthropic cache_control must precede ephemeral <gbrain_turn_context> without persisting it');
    if (armResults.arm2_proactive_prefix_mutating.summary.prefix_sha256_mutated_steps === 0 || !arm2_post_get_page_suppression_mutated) throw new Error('Arm 2 legacy control failed to observe expected systemPromptAddition mutations');
    const armToolShas = new Set(INVENTORY_ARMS.map(a => armResults[a].summary.turns[0]?.steps[0]?.tools_sha256));
    if (armToolShas.size !== INVENTORY_ARMS.length) throw new Error('Anthropic tool-prefix cache scope must isolate tools_sha256 across arms');

    const network_attempts = deadFetch.count();
    if (network_attempts !== 0) throw new Error(`Keyless baseline observed ${network_attempts} network attempt(s)`);

    return {
      corpus_sha256: corpus.corpus_sha256, page_count: corpus.pages.length, network_attempts, reachability, search_ceiling,
      proactive_precision, proactive_recall,
      arm0_prefix_mutations: armResults.arm0_cold_start.summary.prefix_sha256_mutated_steps,
      arm1_prefix_mutations: armResults.arm1_proactive_tail.summary.prefix_sha256_mutated_steps,
      arm1_all_cache_control_before_tail, arm1_zero_tail_persisted_in_history,
      arm2_prefix_mutations: armResults.arm2_proactive_prefix_mutating.summary.prefix_sha256_mutated_steps,
      arm2_post_get_page_suppression_mutated,
      arm_sessions: { arm0_cold_start: armResults.arm0_cold_start.summary, arm1_proactive_tail: armResults.arm1_proactive_tail.summary, arm2_proactive_prefix_mutating: armResults.arm2_proactive_prefix_mutating.summary },
    };
  } finally {
    if (handle && !existingHandle) await handle.cleanup();
    deadFetch.restore();
  }
}

export type ProactiveArmId = 'arm1_proactive_tail' | 'arm2_proactive_prefix_mutating';
const PROACTIVE_ARMS: readonly ProactiveArmId[] = ['arm1_proactive_tail', 'arm2_proactive_prefix_mutating'];

export interface ListPagesSuppressionArmCheck {
  arm: ProactiveArmId;
  expected_slug: string;
  list_pages_contained_slug: boolean;
  turn2_step0_emitted: string[];
  preserved: boolean;
}
export interface ListPagesSuppressionReport {
  safe: boolean;
  network_attempts: number;
  arms: Record<ProactiveArmId, ListPagesSuppressionArmCheck>;
}

/**
 * Deterministic keyless probe running Turn 1 ending in list_pages({ limit: 100, sort: "slug" })
 * followed by Turn 2 Step 0 proactive assembly on real gbrain to verify unopened Turn-2 registry
 * pointers are not suppressed by prior-turn directory listings. Fails closed by default.
 */
export async function checkListPagesSuppressionSafe(
  corpus: GeneratedCorpus,
  buildDir: string,
  existingHandle?: HarborBrainHandle,
  opts?: {
    failClosed?: boolean;
    assembleOverride?: (params: {
      arm: ProactiveArmId;
      sessionId: string;
      turnId: string;
      messages: LoopTranscriptMessage[];
      prompt: string;
    }) => Promise<{ emitted: string[] }>;
  },
): Promise<ListPagesSuppressionReport> {
  const deadFetch = installDeadFetch('inventory-proactive list-pages suppression probe');
  let handle: HarborBrainHandle | null = existingHandle ?? null;
  try {
    const h = (handle ??= await buildHarborBrain(corpus, buildDir));
    const mods = await loadGbrainContextModules(h.buildDir);
    return await withHarborBrainEnv(h.brain.run.env.GBRAIN_HOME, async () => {
    const turn1 = corpus.turns[0];
    const turn2 = corpus.turns[1];
    const baseSystem = `${FROZEN_BASE_SYSTEM}\n\n${h.arm.systemHint()}`;
    const arms = {} as Record<ProactiveArmId, ListPagesSuppressionArmCheck>;

    for (const armId of PROACTIVE_ARMS) {
      const sessionId = `${armId}-list-pages-probe`;
      const tailCoordinator = armId === 'arm1_proactive_tail' ? new mods.TurnTailCoordinator({ initialMode: 'model_request' }) : undefined;
      const contextEngine = mods.createGBrainContextEngine({
        workspaceDir: h.dir,
        promptCacheMode: armId === 'arm1_proactive_tail' ? 'tail_ephemeral' : 'legacy',
        ...(tailCoordinator ? { tailCoordinator } : {}),
      });

      const turn1Step0Ref: { slugs: string[] | null } = { slugs: null };
      const turn1Id = `${sessionId}-turn-1`;
      const turn1Run = await runAgent({
        model: bareModel(INVENTORY_PROACTIVE_DEFAULT_SUBJECT), system: baseSystem, user: turn1.prompt, arm: h.arm,
        submitTool: INVENTORY_SUBMIT_TOOL, maxTurns: 6, wrapUpTurn: false, conversation: {},
        scripted: (history) => {
          if (history.length === 0) return { name: 'get_page', args: { slug: turn1.registry_slug } };
          if (history.length === 1) return { name: 'list_pages', args: { limit: 100, sort: 'slug' } };
          return { name: 'submit_answer', args: parseRegistryToSubmission(turn1, history[0]!.result) };
        },
        beforeModelRequest: async (ctx) => {
          const assembled = await contextEngine.assemble({ sessionId, turnId: turn1Id, messages: ctx.transcript, prompt: turn1.prompt });
          if (armId === 'arm1_proactive_tail' && tailCoordinator) {
            const dynamicTail = tailCoordinator.resolveForModelRequest({ sessionId, turnId: turn1Id }) ?? '';
            const injected = dynamicTail
              ? mods.injectDynamicTailIntoModelRequest({ provider: ctx.provider, model: ctx.model, payload: ctx.payload, dynamicTail })
              : { applied: false, payload: ctx.payload, reason: undefined as string | undefined };
            if (dynamicTail && !injected.applied) {
              throw new InventoryHarnessError('tail_prefix_mutation_leak', `list_pages suppression probe (${armId}) failed to inject Turn-1 dynamic tail into ${ctx.provider} wire payload: ${injected.reason ?? 'unknown'}`);
            }
            if (injected.applied) tailCoordinator.markModelRequestDelivered({ sessionId });
            if (turn1Step0Ref.slugs === null) turn1Step0Ref.slugs = injected.applied ? extractRefSlugs(dynamicTail) : [];
            return { payload: injected.payload as Record<string, unknown> };
          }
          const addition = assembled.systemPromptAddition ?? '';
          const outPayload = appendSystemAddition(ctx.provider, ctx.payload, addition);
          if (turn1Step0Ref.slugs === null) turn1Step0Ref.slugs = extractRefSlugs(addition);
          return { payload: outPayload };
        },
      });
      if (turn1Run.stop !== 'submitted') {
        throw new InventoryHarnessError('retrieval_not_harness', `list_pages suppression probe (${armId}) Turn 1 did not submit cleanly (stop=${turn1Run.stop}${turn1Run.error ? `: ${turn1Run.error}` : ''})`);
      }
      if (!turn1Step0Ref.slugs || !turn1Step0Ref.slugs.includes(turn1.registry_slug)) {
        throw new InventoryHarnessError('retrieval_not_harness', `list_pages suppression probe (${armId}) failed Turn-1 Step-0 baseline pointer delivery for ${turn1.registry_slug} (emitted: ${JSON.stringify(turn1Step0Ref.slugs ?? [])})`);
      }
      const listEv = turn1Run.tools.find(ev => ev.name === 'list_pages');
      if (!listEv || listEv.error || isMcpToolErrorText(listEv.result)) {
        throw new InventoryHarnessError('retrieval_not_harness', `list_pages suppression probe (${armId}) failed to execute Turn-1 list_pages: ${listEv?.error ?? listEv?.result?.slice(0, 200) ?? 'missing'}`);
      }
      const list_pages_contained_slug = extractRefSlugs(listEv.result).includes(turn2.registry_slug);
      if (!list_pages_contained_slug) {
        throw new InventoryHarnessError('retrieval_not_harness', `list_pages({ limit: 100, sort: "slug" }) did not list ${turn2.registry_slug}, so suppression probe would be vacuous`);
      }

      const turn2Ref: { emitted: string[] | null; delivered: boolean } = { emitted: null, delivered: false };
      const turn2Id = `${sessionId}-turn-2`;
      const turn2Run = await runAgent({
        model: bareModel(INVENTORY_PROACTIVE_DEFAULT_SUBJECT), system: baseSystem, user: turn2.prompt, arm: h.arm,
        submitTool: INVENTORY_SUBMIT_TOOL, maxTurns: 1, wrapUpTurn: false, conversation: turn1Run.conversation ?? {},
        scripted: () => ({ name: 'submit_answer', args: { sources: [] } }),
        beforeModelRequest: async (ctx) => {
          if (opts?.assembleOverride) {
            const over = await opts.assembleOverride({ arm: armId, sessionId, turnId: turn2Id, messages: ctx.transcript, prompt: turn2.prompt });
            turn2Ref.emitted = over.emitted;
            turn2Ref.delivered = over.emitted.length > 0;
            return { payload: ctx.payload };
          }
          const assembled = await contextEngine.assemble({ sessionId, turnId: turn2Id, messages: ctx.transcript, prompt: turn2.prompt });
          if (armId === 'arm1_proactive_tail' && tailCoordinator) {
            const dynamicTail = tailCoordinator.resolveForModelRequest({ sessionId, turnId: turn2Id }) ?? '';
            const injected = dynamicTail
              ? mods.injectDynamicTailIntoModelRequest({ provider: ctx.provider, model: ctx.model, payload: ctx.payload, dynamicTail })
              : { applied: false, payload: ctx.payload, reason: undefined as string | undefined };
            if (dynamicTail && !injected.applied) {
              throw new InventoryHarnessError('tail_prefix_mutation_leak', `list_pages suppression probe (${armId}) failed to inject Turn-2 dynamic tail into ${ctx.provider} wire payload: ${injected.reason ?? 'unknown'}`);
            }
            if (injected.applied) tailCoordinator.markModelRequestDelivered({ sessionId });
            turn2Ref.emitted = injected.applied ? extractRefSlugs(dynamicTail) : [];
            turn2Ref.delivered = injected.applied;
            return { payload: injected.payload as Record<string, unknown> };
          }
          const addition = assembled.systemPromptAddition ?? '';
          const outPayload = appendSystemAddition(ctx.provider, ctx.payload, addition);
          turn2Ref.emitted = extractRefSlugs(addition);
          turn2Ref.delivered = addition.length > 0;
          return { payload: outPayload };
        },
      });
      if (turn2Run.stop !== 'submitted') {
        throw new InventoryHarnessError('retrieval_not_harness', `list_pages suppression probe (${armId}) Turn 2 did not submit cleanly (stop=${turn2Run.stop}${turn2Run.error ? `: ${turn2Run.error}` : ''})`);
      }
      const turn2Emitted = turn2Ref.emitted ?? [];
      arms[armId] = {
        arm: armId,
        expected_slug: turn2.registry_slug,
        list_pages_contained_slug,
        turn2_step0_emitted: turn2Emitted,
        preserved: turn2Ref.delivered && turn2Emitted.includes(turn2.registry_slug),
      };
    }

    const network_attempts = deadFetch.count();
    if (network_attempts !== 0) throw new Error(`list_pages suppression probe observed ${network_attempts} network attempt(s)`);
    const safe = PROACTIVE_ARMS.every(a => arms[a].list_pages_contained_slug && arms[a].preserved);
    if (!safe && opts?.failClosed !== false) {
      const suppressed = PROACTIVE_ARMS.filter(a => !arms[a].preserved).map(a => `${a} emitted=${JSON.stringify(arms[a].turn2_step0_emitted)}`).join('; ');
      throw new InventoryHarnessError(
        'list_pages_slug_suppression',
        `Turn-1 list_pages({ limit: 100, sort: "slug" }) suppressed unopened Turn-2 pointer ${turn2.registry_slug} on real gbrain (${suppressed}); upgrade gbrain past GST-5938 before launching paid runs`,
      );
    }
    return { safe, network_attempts, arms };
    });
  } finally {
    if (handle && !existingHandle) await handle.cleanup();
    deadFetch.restore();
  }
}

export interface PlantedBugSelftestReport {
  passed: boolean; network_attempts: number; missing_registry_aborted: boolean; tiny_registry_ceiling_aborted: boolean;
  arm1_mutation_aborted: boolean; scorer_exact_diff_caught: boolean;
}

async function expectFaultCode(code: InventoryFaultCode, fn: () => Promise<unknown>, messagePattern?: RegExp): Promise<boolean> {
  try { await fn(); return false; } catch (err) {
    return err instanceof InventoryHarnessError && err.code === code && (!messagePattern || messagePattern.test(err.message));
  }
}

/** Fail-closed planted-bug selftest (mutates its disposable brain handle in place after read-only checks). */
export async function runPlantedBugSelftest(corpus: GeneratedCorpus, buildDir: string, disposableHandle?: HarborBrainHandle): Promise<PlantedBugSelftestReport> {
  const deadFetch = installDeadFetch('inventory-proactive selftest');
  let handle: HarborBrainHandle | null = disposableHandle ?? null;
  try {
    const h = (handle ??= await buildHarborBrain(corpus, buildDir));
    // 1. Arm-1 system mutation -> tail_prefix_mutation_leak (read-only)
    const arm1_mutation_aborted = await expectFaultCode('tail_prefix_mutation_leak', () => runInventorySession({
      handle: h, corpus, armId: 'arm1_proactive_tail', model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT,
      repeat: 1, scriptedByTurn: scriptedOracle, plantArm1SystemMutation: true,
    }));

    // 2. Tiny single-chunk registry -> search_ceiling_breach (live MCP put_page on disposable brain, asserting MCP success)
    const tinyCorpus = withTinySingleChunkRegistry(corpus);
    const tinyPage = tinyCorpus.pages.find(p => p.slug === 'reference/network-roster')!;
    await callMcpOk(h.brain.client!, 'put_page', {
      slug: 'reference/network-roster', content: tinyPage.content, allow_shrink: true, force: true, request_id: 'selftest-tiny-registry',
    });
    const tiny_registry_ceiling_aborted = await expectFaultCode('search_ceiling_breach', () => verifySearchCeiling(h.arm, tinyCorpus));

    // 3. Missing registry -> retrieval_not_harness specifically from list_pages absence (asserting delete_page MCP success)
    await callMcpOk(h.brain.client!, 'delete_page', {
      slug: 'reference/network-roster', force: true, request_id: 'selftest-delete-registry',
    });
    const missing_registry_aborted = await expectFaultCode('retrieval_not_harness', () => verifyReachability(h.arm, corpus), /absent from list_pages/);

    // 4. Missing/extra ID -> exact_match false with exact diff
    const dropped = corpus.gold.turn1.active_ids[0]!;
    const diff = scoreTurnAnswer(corpus.turns[0], corpus.gold, { ids: [...corpus.gold.turn1.active_ids.slice(1), 'stn-zzzz'], count: corpus.gold.turn1.active_count, sources: ['reference/network-roster'] });
    const scorer_exact_diff_caught = !diff.exact_match && diff.missing_ids.length === 1 && diff.missing_ids[0] === dropped && diff.extra_ids.length === 1 && diff.extra_ids[0] === 'stn-zzzz';

    const network_attempts = deadFetch.count();
    if (network_attempts !== 0) throw new Error(`Planted-bug selftest observed ${network_attempts} network attempt(s)`);

    const passed = missing_registry_aborted && tiny_registry_ceiling_aborted && arm1_mutation_aborted && scorer_exact_diff_caught;
    if (!passed) throw new Error(`Planted-bug selftest failed: ${JSON.stringify({ missing_registry_aborted, tiny_registry_ceiling_aborted, arm1_mutation_aborted, scorer_exact_diff_caught })}`);
    return { passed, network_attempts, missing_registry_aborted, tiny_registry_ceiling_aborted, arm1_mutation_aborted, scorer_exact_diff_caught };
  } finally {
    if (handle && !disposableHandle) await handle.cleanup();
    deadFetch.restore();
  }
}

export async function runKeylessCi(opts: { outputDir: string; seed?: number; gbrainSpec?: string }) {
  assertKeylessCiOutputSafe(opts.outputDir);
  const startedAt = new Date().toISOString();
  const sourceTree = sourceTreeIdentity();
  const seed = parseFiniteSeed(opts.seed ?? DEFAULT_CORPUS_SEED);
  const corpus = buildVerifiedCorpus(seed);
  const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);

  const { baseline, listPagesSafe, selftest, networkAttempts } = await withHermeticEnv('invp', async () => {
    const buildGuard = installDeadFetch('inventory-proactive ci-build');
    let cleanHandle: HarborBrainHandle;
    let buildAttempts = 0;
    try {
      cleanHandle = await buildHarborBrain(corpus, gut.root);
      buildAttempts = buildGuard.count();
    } finally {
      buildGuard.restore();
    }
    try {
      const b = await runKeylessBaseline(corpus, gut.root, cleanHandle);
      const lps = await checkListPagesSuppressionSafe(corpus, gut.root, cleanHandle);
      const s = await runPlantedBugSelftest(corpus, gut.root, cleanHandle);
      return { baseline: b, listPagesSafe: lps, selftest: s, networkAttempts: buildAttempts + b.network_attempts + lps.network_attempts + s.network_attempts };
    } finally { await cleanHandle.cleanup(); }
  });
  if (networkAttempts !== 0) throw new Error(`Keyless CI observed ${networkAttempts} network attempt(s)`);

  mkdirSync(opts.outputDir, { recursive: true });
  const ciClaimPath = join(opts.outputDir, '.run-claim.json');
  try {
    writeFileSync(ciClaimPath, JSON.stringify({ mode: 'keyless-ci', pid: process.pid, claimed_at: new Date().toISOString() }) + '\n', { flag: 'wx' });
  } catch (err) {
    throw new Error(`Refusing to run keyless CI into claimed output directory ${opts.outputDir}: ${(err as Error).message}`);
  }
  const outPath = join(opts.outputDir, 'receipt.json');
  try {
    assertKeylessCiOutputSafe(opts.outputDir, { ignoreClaim: true });
    const product = productIdentityFor(gut);
    writeReceipt(outPath, {
      schema_version: RECEIPT_SCHEMA_VERSION, benchmark_version: BENCHMARK_VERSION, category: INVENTORY_PROACTIVE_CATEGORY_CI,
      run_status: 'completed', verdict: 'pass', n_total: 3, n_scored: 3, completion_rate: 1, errors: [], publishable: false,
      gbrain_version: product.version ?? gut.version ?? gbrainVersion(), gbrain_pin: gbrainPin(),
      resolved_config: { decide: DECIDE_OFF, seed, arms: INVENTORY_ARMS, tools: HARNESS_LOADING_TOOLS },
      hashes: { corpus_sha256: corpus.corpus_sha256 }, started_at: startedAt, finished_at: new Date().toISOString(),
      execution: { source_tree: sourceTree, product },
      accounting: { planned: 3, attempted: 3, scored: 3, errors: 0, misses: 0, source: 'runner' },
      ...noModelSpend('keyless deterministic CI + selftest (zero model calls)'),
      data: {
        schema: INVENTORY_PROACTIVE_SCHEMA, corpus_sha256: corpus.corpus_sha256, page_count: corpus.pages.length, network_attempts: networkAttempts,
        reachability_passed: baseline.reachability.ok, search_ceiling_passed: baseline.search_ceiling.every(r => r.within_cap),
        proactive_precision: baseline.proactive_precision, proactive_recall: baseline.proactive_recall,
        arm1_prefix_sha256_mutated_steps: baseline.arm1_prefix_mutations,
        arm1_cache_control_before_tail: baseline.arm1_all_cache_control_before_tail,
        arm1_zero_tail_persisted: baseline.arm1_zero_tail_persisted_in_history,
        arm2_prefix_sha256_mutated_steps: baseline.arm2_prefix_mutations,
        arm2_post_get_page_suppression_mutated: baseline.arm2_post_get_page_suppression_mutated,
        list_pages_suppression_safe: listPagesSafe.safe,
        selftest_passed: selftest.passed, selftest, search_ceiling: baseline.search_ceiling,
      },
    });
  } finally {
    rmSync(ciClaimPath, { force: true });
  }
  return { receiptPath: outPath, baseline, listPagesSafe, selftest };
}

function requiredPreflightKeysFor(model: string): { probed: PreflightKeyEnv[]; presence: NonProbedProviderKeyEnv[] } {
  const b = bareModel(model);
  if (b.startsWith('claude')) return { probed: ['ANTHROPIC_API_KEY'], presence: [] };
  if (b.startsWith('gemini-')) return { probed: ['GEMINI_API_KEY'], presence: [] };
  if (b.startsWith('particle-')) return { probed: [], presence: ['PARTICLE_API_KEY'] };
  return { probed: ['OPENAI_API_KEY'], presence: [] };
}

/** 1-call live OpenAI-compatible preflight (Particle or Gemini) bound to an actively installed PaidRequestGuard; aborts on 401/402/403/429, non-2xx, or empty 200 without logging keys/headers. */
export async function probeCompatPreflight(
  model: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ ok: true; status: number; model: string; request: ReceiptRequest; meta: ResponseMeta }> {
  const isGemini = bareModel(model).startsWith('gemini-');
  const label = isGemini ? 'Gemini' : 'Particle';
  if (!paidRequestGuardActive()) {
    throw new Error(`Refusing live ${label} preflight without an actively installed PaidRequestGuard; open a budget-ledger run and install its guard first.`);
  }
  const canonical = model.includes(':') ? model : `${isGemini ? 'gemini' : 'particle'}:${model}`;
  const reqOpts = isGemini
    ? { effort: 'low', maxOutputTokens: 512, outputFloor: 512 }
    : { effort: 'none', maxOutputTokens: 16, outputFloor: 16 };
  const req = compatRequest(canonical, [{ role: 'user', content: 'Reply with ok.' }], reqOpts, env);
  assertMetered(req);
  const res = await globalThis.fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Live ${label} key/quota preflight failed for ${canonical} (HTTP ${res.status})`);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`Live ${label} key/quota preflight failed for ${canonical}: HTTP ${res.status} with empty body`);
  let parsed: Record<string, unknown>;
  try {
    const j = JSON.parse(trimmed);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('non-object');
    parsed = j as Record<string, unknown>;
  } catch {
    throw new Error(`Live ${label} key/quota preflight failed for ${canonical}: HTTP ${res.status} with non-JSON body`);
  }
  const choices = parsed.choices as Array<{ finish_reason?: unknown; message?: { content?: unknown } }> | undefined;
  const hasContent = Array.isArray(choices) && choices.some(c => typeof c?.message?.content === 'string' && c.message.content.trim().length > 0);
  const usage = parsed.usage as { completion_tokens?: unknown } | undefined;
  const hitLenWithTokens = Array.isArray(choices) && choices.some(c => c?.finish_reason === 'length') && typeof usage?.completion_tokens === 'number' && usage.completion_tokens > 0;
  if (!hasContent && !hitLenWithTokens) {
    throw new Error(`Live ${label} key/quota preflight failed for ${canonical}: HTTP ${res.status} with empty completion choices`);
  }
  return { ok: true, status: res.status, model: canonical, request: req.sent, meta: responseMeta(parsed) };
}

/** 1-call live Particle preflight bound to an actively installed PaidRequestGuard; aborts on 401/402/403/429, non-2xx, or empty 200 without logging keys/headers. */
export async function probeParticlePreflight(
  model: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ ok: true; status: number; model: string }> {
  const r = await probeCompatPreflight(model, env);
  return { ok: r.ok, status: r.status, model: r.model };
}

export function buildStage0Receipt(params: {
  model: string; repeats: number; seed: number; corpusSha256: string; startedAt: string;
  product: ReturnType<typeof productIdentityFor>; sessionsByArm: Record<ArmId, SessionScoreSummary[]>;
  sourceTree?: SourceTreeIdentity; claimOutputDir?: string;
  duplicateKeys?: number; budgetSummary?: Pick<RunSummary, 'actual_usd' | 'input_tokens' | 'output_tokens'> | null;
  rawSessionsFile?: string; fatalError?: unknown; fatalFromInfraStop?: boolean;
}): { receipt: Receipt; arms: Record<ArmId, ArmAggregateSummary>; verdict: Stage0GateVerdict } {
  const arms: Record<ArmId, ArmAggregateSummary> = {
    arm0_cold_start: summarizeArm('arm0_cold_start', params.sessionsByArm.arm0_cold_start),
    arm1_proactive_tail: summarizeArm('arm1_proactive_tail', params.sessionsByArm.arm1_proactive_tail),
    arm2_proactive_prefix_mutating: summarizeArm('arm2_proactive_prefix_mutating', params.sessionsByArm.arm2_proactive_prefix_mutating),
  };
  const allTurns = Object.values(params.sessionsByArm).flatMap(ss => ss.flatMap(s => s.turns.map(t => ({ session: s.session_id, turn: t }))));
  const errors: ProbeError[] = allTurns
    .filter(({ turn }) => INFRA_STOPS.has(turn.stop))
    .map(({ session, turn }) => ({
      probe_id: `${session}/turn-${turn.turn_index}`,
      origin: turn.stop === 'harness_error' ? 'harness' : 'dependency',
      message: `stop=${turn.stop}${turn.error ? ` (${turn.error})` : ''}`,
    }));
  if (params.fatalError && (!params.fatalFromInfraStop || errors.length === 0)) {
    errors.push({ probe_id: 'stage0-session-loop', origin: 'harness', message: scrubAttemptError(params.fatalError instanceof Error ? params.fatalError.message : String(params.fatalError)) });
  }
  const verdict = evaluateStage0Gates(arms, params.duplicateKeys ?? 0, { expectedRepeats: params.repeats, sessionsByArm: params.sessionsByArm });
  const armUsage = sumUsage(Object.values(arms).map(a => a.usage));
  const armUsd = Object.values(arms).reduce((s, a) => s + a.total_usd, 0);
  const totalTurns = params.repeats * INVENTORY_ARMS.length * 3;
  const infraTurnCount = allTurns.filter(({ turn }) => INFRA_STOPS.has(turn.stop)).length;
  const scoredTurns = allTurns.length - infraTurnCount;
  const exactTotal = Object.values(arms).reduce((s, a) => s + a.exact_complete_turns, 0);
  const hasErrors = errors.length > 0 || scoredTurns < totalTurns;
  const topUsd = params.budgetSummary ? Math.max(armUsd, params.budgetSummary.actual_usd) : armUsd;
  const topIn = params.budgetSummary ? Math.max(armUsage.total_input, params.budgetSummary.input_tokens) : armUsage.total_input;
  const topOut = params.budgetSummary ? Math.max(armUsage.output, params.budgetSummary.output_tokens) : armUsage.output;
  const receipt: Receipt = {
    schema_version: RECEIPT_SCHEMA_VERSION, benchmark_version: BENCHMARK_VERSION, category: INVENTORY_PROACTIVE_CATEGORY_STAGE0,
    run_status: hasErrors ? 'error' : 'completed',
    ...(hasErrors ? {} : { verdict: verdict.passed ? 'pass' : 'fail' }),
    n_total: totalTurns, n_scored: scoredTurns, completion_rate: totalTurns > 0 ? scoredTurns / totalTurns : 0, errors, publishable: false,
    gbrain_version: params.product.version ?? gbrainVersion(), gbrain_pin: gbrainPin(),
    resolved_config: { uncounted_stage0_smoke: true, model: params.model, repeats: params.repeats, seed: params.seed, arms: INVENTORY_ARMS },
    hashes: { corpus_sha256: params.corpusSha256 }, started_at: params.startedAt, finished_at: new Date().toISOString(),
    execution: { source_tree: params.sourceTree ?? (params.claimOutputDir ? readClaimedSourceTree(params.claimOutputDir) : sourceTreeIdentity()), product: params.product },
    accounting: { planned: totalTurns, attempted: Math.min(totalTurns, Math.max(allTurns.length, scoredTurns + errors.length)), scored: scoredTurns, errors: Math.min(totalTurns - scoredTurns, errors.length), misses: Math.max(0, scoredTurns - exactTotal), source: 'runner' },
    cost: { usd: topUsd, input_tokens: topIn, output_tokens: topOut, basis: params.budgetSummary ? 'participant ledger summary (includes preflight)' : 'normalized provider usage via q1/usage.ts' },
    delivered_tokens: { tokens: armUsage.total_input + armUsage.output, basis: 'normalized provider usage via q1/usage.ts' },
    data: {
      schema: INVENTORY_PROACTIVE_SCHEMA, uncounted_stage0_smoke: true,
      ...(params.rawSessionsFile ? { raw_sessions_file: params.rawSessionsFile } : {}),
      arms, verdict, sessions: params.sessionsByArm,
    },
  };
  return { receipt, arms, verdict };
}

const PUBLIC_REDACT_KEYS = new Set([
  'usd', 'total_usd', 'mean_usd_per_session', 'usd_per_exact_complete_turn', 'actual_usd', 'budget_usd',
  'program_cap_usd', 'overshoot_usd', 'ledger', 'raw_sessions_file',
  'paid_window', 'window_cap_usd', 'budget_run_id', 'pilot_budget_run_id', 'pilot_budget_usd',
  'counted_budget_usd', 'pilot_receipt_path',
]);
const CAPY_LOCAL_PATH_RE = /(?:^|[\s"'=(:,\[])(?:\/workspace\/|~\/\.capy\/|\$HOME\/\.capy\/)/;
const PUBLIC_DOLLAR_RE = /\$\s?\d[\d,]*(?:\.\d+)?/g;
const PUBLIC_SECRET_RE = /(?:(?:authorization|x-api-key|api[_-]?key|access[_-]?token|secret)\s*["']?\s*[:=]\s*["']?(?:Bearer\s+)?[^\s,;'"}\]\)]+|\bBearer\s+\S+|\b(?:sk|pk|rk)-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|https?:\/\/[^@\s/]+:[^@\s/]+@)/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s"'<>]+/gi;
const PUBLIC_CREDENTIAL_ASSERT_RE = /(?:\bBearer\s+[A-Za-z0-9._-]{6,}|\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|(?:x-api-key|authorization|api[_-]?key)\s*["']?\s*[:=]\s*["']?(?!<redacted>)[A-Za-z0-9._-]{6,})/i;

/**
 * Scrub raw provider error bodies to allowlisted status/error classes (never persisting echoed HTTP bodies,
 * Authorization/Bearer headers, query-string keys, or local machine paths into private logs or checkpoints).
 */
export function scrubAttemptError(raw: string): string {
  const trimmed = raw.trim();
  const httpPrefix = /^(?:provider\s+error\s+|HTTP\s+)(\d{3})(?:\s*[:\s]|$)/i.exec(trimmed)
    ?? /^([1-5]\d{2})(?:\s*:|\s+with\s+a\s+body\b|$)/i.exec(trimmed)
    ?? /\banswered\s+(?:HTTP\s+)?(\d{3})\b/i.exec(trimmed)
    ?? /\(HTTP\s+(\d{3})\)/i.exec(trimmed);
  if (httpPrefix) {
    const code = httpPrefix[1]!;
    if (/without\s+choices|not\s+JSON/i.test(trimmed)) {
      return `http=${code} malformed_provider_response (raw provider body omitted)`;
    }
    if (/^budget:/i.test(trimmed) || /\bcredit\s+exhausted\b|\bbilling\s+refused\b|\bmetering\s+proxy\s+refused\b/i.test(trimmed)) {
      return `http=${code} budget_refusal (raw provider body omitted)`;
    }
    return `http=${code} provider_error (raw provider body omitted)`;
  }
  if (/^network:/i.test(trimmed)) {
    const statusInNet = /reading\s+the\s+(\d{3})\s+body/i.exec(trimmed);
    return statusInNet
      ? `network_error http=${statusInNet[1]} (raw body read failure omitted)`
      : 'network_error (raw transport detail omitted)';
  }
  const withoutBody = trimmed.replace(/\bBody:\s*[\s\S]*$/i, 'Body: <raw provider body omitted>');
  const clean = scrubMachinePaths(withoutBody)
    .replace(/(?:\/home\/|\/Users\/)[^/\s"'<>]+\/[^\s"'<>]*/g, '<local-path>')
    .replace(/(?:\/workspace\/|~\/\.capy\/|\$HOME\/\.capy\/)[^\s"'<>]*/g, '<local-path>')
    .replace(PUBLIC_SECRET_RE, '<redacted>')
    .replace(QUERY_SECRET_RE, '$1<redacted>');
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

/** Scrub raw provider bodies/secrets from rethrown paid-runner exceptions while preserving harness/window/budget error classes. */
export function sanitizeThrownError(err: unknown): Error {
  if (err instanceof InventoryHarnessError || err instanceof WindowRefusal) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const safe = scrubAttemptError(raw);
  if (err instanceof BudgetExceededError) return new BudgetExceededError(safe);
  return new Error(safe);
}

function sanitizePublicError(err: ProbeError): ProbeError {
  const msg = err.message;
  const stopMatch = msg.match(/\bstop=([a-z_]+)/i);
  const statusMatch = msg.match(/\bprovider\s+error\s+(\d{3})\b/i)
    ?? msg.match(/\bProviderError\b[^\n]*?\b(\d{3})\b/i)
    ?? msg.match(/\bHTTP\s+(\d{3})\b/i)
    ?? msg.match(/\bhttp=(\d{3})\b/i);
  if (err.origin === 'dependency' || statusMatch !== null || (stopMatch && INFRA_STOPS.has(stopMatch[1]!.toLowerCase()) && stopMatch[1]!.toLowerCase() !== 'harness_error')) {
    const parts = [
      stopMatch ? `stop=${stopMatch[1]!.toLowerCase()}` : 'provider_error',
      ...(statusMatch ? [`http=${statusMatch[1]}`] : []),
    ];
    return { probe_id: err.probe_id, origin: err.origin, message: `${parts.join(' ')} (raw provider diagnostic omitted from public receipt)` };
  }
  const clean = msg
    .replace(PUBLIC_DOLLAR_RE, '$<redacted>')
    .replace(PUBLIC_SECRET_RE, '<redacted>');
  return { probe_id: err.probe_id, origin: err.origin, message: clean.length > 320 ? `${clean.slice(0, 317)}...` : clean };
}

function stripPublicSpendKeys(value: unknown, keyPath = ''): unknown {
  if (typeof value === 'string') return value.replace(PUBLIC_DOLLAR_RE, '$<redacted>');
  if (Array.isArray(value)) return value.map(item => stripPublicSpendKeys(item, keyPath));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (PUBLIC_REDACT_KEYS.has(k)) continue;
      if (k === 'error' && keyPath === 'turns' && typeof v === 'string') {
        const stopLabel = typeof obj.stop === 'string' ? obj.stop : 'error';
        out[k] = `stop=${stopLabel} (raw diagnostic kept in private receipt)`;
        continue;
      }
      out[k] = stripPublicSpendKeys(v, k);
    }
    return out;
  }
  return value;
}

function assertPrivateReceiptInput(privateReceipt: Receipt, label: string): void {
  const rawObj = privateReceipt as unknown as Record<string, unknown>;
  const hashes = (privateReceipt.hashes ?? {}) as Record<string, unknown>;
  if (
    rawObj.public_redaction_note !== undefined
    || hashes.raw_receipt_sha256 !== undefined
    || rawObj.raw_receipt_sha256 !== undefined
  ) {
    throw new Error(`Refusing to redact an already-redacted public ${label} receipt (contains public_redaction_note or raw_receipt_sha256); pass the original private receipt.`);
  }
}

/** Build a scrubbed public Stage-0 receipt (publishable: false, uncounted_stage0_smoke: true, zero dollar fields, credentials, or local paths). */
export function buildPublicStage0Receipt(
  privateReceipt: Receipt,
  opts: { runnerCommit: string; rawReceiptSha256: string; finalizedByCommit?: string },
): Record<string, unknown> {
  assertPrivateReceiptInput(privateReceipt, 'Stage-0');
  const recordedHead = privateReceipt.execution?.source_tree?.git_head ?? null;
  if (recordedHead && opts.runnerCommit !== recordedHead) {
    throw new Error(`Stage-0 public receipt runnerCommit (${opts.runnerCommit}) does not match recorded execution.source_tree.git_head (${recordedHead})`);
  }
  const data = (privateReceipt.data ?? {}) as Record<string, unknown>;
  const arms = (data.arms ?? {}) as Record<string, ArmAggregateSummary>;
  const totalUsage = sumUsage(Object.values(arms).map(a => a.usage).filter(Boolean));
  const sanitizedErrors = privateReceipt.errors.map(sanitizePublicError);
  const rawPublic = {
    schema_version: privateReceipt.schema_version,
    benchmark_version: privateReceipt.benchmark_version,
    category: privateReceipt.category,
    run_status: privateReceipt.run_status,
    ...(privateReceipt.verdict !== undefined ? { verdict: privateReceipt.verdict } : {}),
    n_total: privateReceipt.n_total,
    n_scored: privateReceipt.n_scored,
    completion_rate: privateReceipt.completion_rate,
    errors: sanitizedErrors,
    publishable: false,
    uncounted_stage0_smoke: true,
    gbrain_version: privateReceipt.gbrain_version,
    gbrain_pin: privateReceipt.gbrain_pin,
    runner_attestation: {
      runner_commit: opts.runnerCommit,
      ...(opts.finalizedByCommit ? { finalized_by_commit: opts.finalizedByCommit } : {}),
      source_tree_sha256: privateReceipt.execution?.source_tree?.sha256 ?? null,
      worktree_clean: privateReceipt.execution?.source_tree?.dirty === false,
      attested_at: privateReceipt.started_at,
    },
    resolved_config: stripPublicSpendKeys(privateReceipt.resolved_config ?? {}),
    hashes: { ...(privateReceipt.hashes ?? {}), raw_receipt_sha256: opts.rawReceiptSha256 },
    started_at: privateReceipt.started_at,
    finished_at: privateReceipt.finished_at,
    execution: stripPublicSpendKeys(privateReceipt.execution),
    accounting: stripPublicSpendKeys(privateReceipt.accounting),
    cost: null,
    delivered_tokens: null,
    latency_ms: null,
    usage_tokens: {
      input_tokens: totalUsage.uncached_input,
      output_tokens: totalUsage.output,
      cache_read_tokens: totalUsage.cache_read,
      cache_write_tokens: totalUsage.cache_write,
    },
    data: stripPublicSpendKeys(data),
    public_redaction_note: 'Spend totals, cap fields, local ledger paths, raw provider diagnostics, and raw session transcripts are omitted for public repository hygiene; the unredacted receipt is archived privately with matching raw_receipt_sha256.',
  };
  const scrubbed = scrubMachinePaths(rawPublic) as Record<string, unknown>;
  const violations = validateStoredReceipt(scrubbed);
  if (violations.length > 0) throw new Error(`Stage-0 public receipt schema violations: ${violations.join('; ')}`);
  const serialized = JSON.stringify(scrubbed, null, 2);
  if (MACHINE_LOCAL_PATH.test(serialized) || CAPY_LOCAL_PATH_RE.test(serialized)) {
    throw new Error('Scrubbed Stage-0 public receipt still contains a machine-local or workspace path');
  }
  if (/\$\s?\d/.test(serialized)) {
    throw new Error('Scrubbed Stage-0 public receipt still contains a dollar figure');
  }
  if (PUBLIC_CREDENTIAL_ASSERT_RE.test(serialized)) {
    throw new Error('Scrubbed Stage-0 public receipt still contains a credential-shaped token');
  }
  return scrubbed;
}

/** Build a scrubbed public counted confirmation receipt (zero dollar fields, caps, window grants, credentials, or local paths). */
export function buildPublicCountedReceipt(
  privateReceipt: Receipt,
  opts: { runnerCommit: string; rawReceiptSha256: string; finalizedByCommit?: string },
): Record<string, unknown> {
  assertPrivateReceiptInput(privateReceipt, 'counted');
  if (privateReceipt.category !== INVENTORY_PROACTIVE_CATEGORY_COUNTED) {
    throw new Error(`Expected counted category ${INVENTORY_PROACTIVE_CATEGORY_COUNTED}, got ${privateReceipt.category}`);
  }
  const recordedHead = privateReceipt.execution?.source_tree?.git_head ?? null;
  if (recordedHead && opts.runnerCommit !== recordedHead) {
    throw new Error(`Counted public receipt runnerCommit (${opts.runnerCommit}) does not match recorded execution.source_tree.git_head (${recordedHead})`);
  }
  const data = (privateReceipt.data ?? {}) as Record<string, unknown>;
  const pooledArms = (data.pooled_arms ?? {}) as Record<string, ArmAggregateSummary>;
  const totalUsage = sumUsage(Object.values(pooledArms).map(a => a.usage).filter(Boolean));
  const sanitizedErrors = privateReceipt.errors.map(sanitizePublicError);
  const rawPublic = {
    schema_version: privateReceipt.schema_version,
    benchmark_version: privateReceipt.benchmark_version,
    category: privateReceipt.category,
    run_status: privateReceipt.run_status,
    ...(privateReceipt.verdict !== undefined ? { verdict: privateReceipt.verdict } : {}),
    n_total: privateReceipt.n_total,
    n_scored: privateReceipt.n_scored,
    completion_rate: privateReceipt.completion_rate,
    errors: sanitizedErrors,
    publishable: privateReceipt.publishable,
    gbrain_version: privateReceipt.gbrain_version,
    gbrain_pin: privateReceipt.gbrain_pin,
    runner_attestation: {
      runner_commit: opts.runnerCommit,
      ...(opts.finalizedByCommit ? { finalized_by_commit: opts.finalizedByCommit } : {}),
      source_tree_sha256: privateReceipt.execution?.source_tree?.sha256 ?? null,
      worktree_clean: privateReceipt.execution?.source_tree?.dirty === false,
      attested_at: privateReceipt.started_at,
    },
    resolved_config: stripPublicSpendKeys(privateReceipt.resolved_config ?? {}),
    hashes: { ...(privateReceipt.hashes ?? {}), raw_receipt_sha256: opts.rawReceiptSha256 },
    started_at: privateReceipt.started_at,
    finished_at: privateReceipt.finished_at,
    execution: stripPublicSpendKeys(privateReceipt.execution),
    accounting: stripPublicSpendKeys(privateReceipt.accounting),
    cost: null,
    delivered_tokens: null,
    latency_ms: null,
    usage_tokens: {
      input_tokens: totalUsage.uncached_input,
      output_tokens: totalUsage.output,
      cache_read_tokens: totalUsage.cache_read,
      cache_write_tokens: totalUsage.cache_write,
    },
    data: stripPublicSpendKeys(data),
    public_redaction_note: 'Dollar totals, per-session/per-turn dollar fields, budget caps, paid-window grants, local ledger paths, raw provider diagnostics, and raw session transcripts are omitted for public repository hygiene; relative cost ratios remain in gate verdicts and the unredacted receipt is archived privately with matching raw_receipt_sha256.',
  };
  const scrubbed = scrubMachinePaths(rawPublic) as Record<string, unknown>;
  const violations = validateStoredReceipt(scrubbed);
  if (violations.length > 0) throw new Error(`Counted public receipt schema violations: ${violations.join('; ')}`);
  const serialized = JSON.stringify(scrubbed, null, 2);
  if (MACHINE_LOCAL_PATH.test(serialized) || CAPY_LOCAL_PATH_RE.test(serialized)) {
    throw new Error('Scrubbed counted public receipt still contains a machine-local or workspace path');
  }
  if (/\$\s?\d/.test(serialized)) {
    throw new Error('Scrubbed counted public receipt still contains a dollar figure');
  }
  if (PUBLIC_CREDENTIAL_ASSERT_RE.test(serialized)) {
    throw new Error('Scrubbed counted public receipt still contains a credential-shaped token');
  }
  return scrubbed;
}

/** Read a private counted receipt from disk, scrub it via buildPublicCountedReceipt, and write the public JSON. */
export function writePublicCountedReceipt(
  privateReceiptPath: string,
  outputPath: string,
  opts: { runnerCommit: string; finalizedByCommit?: string },
): { outputPath: string; rawReceiptSha256: string; publicReceipt: Record<string, unknown> } {
  const absIn = resolve(privateReceiptPath);
  const absOut = resolve(outputPath);
  if (absIn === absOut) {
    throw new Error(`Refusing to write public counted receipt over private input: ${absOut}`);
  }
  const rawBytes = readFileSync(absIn);
  const rawReceiptSha256 = createHash('sha256').update(rawBytes).digest('hex');
  const privateReceipt = JSON.parse(rawBytes.toString('utf8')) as Receipt;
  const publicReceipt = buildPublicCountedReceipt(privateReceipt, {
    runnerCommit: opts.runnerCommit,
    rawReceiptSha256,
    finalizedByCommit: opts.finalizedByCommit,
  });
  mkdirSync(dirname(absOut), { recursive: true });
  try {
    writeFileSync(absOut, `${JSON.stringify(publicReceipt, null, 2)}\n`, { flag: 'wx' });
  } catch (err) {
    throw new Error(`Refusing to overwrite existing public counted receipt at ${absOut}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { outputPath: absOut, rawReceiptSha256, publicReceipt };
}

/** Bind the granted paid-window cap and run-budget ceiling into startPaidRun so BudgetRun.reserve enforces both in-transaction. */
export function paidRunBudgetOptions(
  budgetOpts: ReturnType<typeof budgetOptionsFrom>,
  windowCapUsd: number | undefined,
  runBudgetMaxUsd?: number | undefined,
): ReturnType<typeof budgetOptionsFrom> & { estimateUsd: null } {
  const programCapMaxUsd = windowCapUsd !== undefined
    ? (budgetOpts.programCapMaxUsd != null ? Math.min(budgetOpts.programCapMaxUsd, windowCapUsd) : windowCapUsd)
    : budgetOpts.programCapMaxUsd;
  const candidates = [budgetOpts.runBudgetMaxUsd, windowCapUsd, runBudgetMaxUsd].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  const boundRunBudgetMaxUsd = candidates.length > 0 ? Math.min(...candidates) : undefined;
  return {
    ...budgetOpts,
    ...(programCapMaxUsd != null ? { programCapMaxUsd } : {}),
    ...(boundRunBudgetMaxUsd !== undefined ? { runBudgetMaxUsd: boundRunBudgetMaxUsd } : {}),
    estimateUsd: null,
  };
}

const RUNNER_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function canonicalizePathForTreeCheck(targetPath: string, depth = 0): string {
  if (depth > 16) throw new Error(`Refusing path with excessive symlink nesting: ${targetPath}`);
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    try {
      if (lstatSync(cur).isSymbolicLink()) {
        const linked = resolve(dirname(cur), readlinkSync(cur));
        return canonicalizePathForTreeCheck(missing.length ? join(linked, ...missing) : linked, depth + 1);
      }
    } catch { /* non-existent segment */ }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    missing.unshift(basename(cur));
    cur = parent;
  }
  const realBase = realpathSync(cur);
  return missing.length ? join(realBase, ...missing) : realBase;
}

/** Refuse non-gitignored repo-internal ledger or output paths before paid work so pilot writes cannot mutate source_tree.sha256 before the counted run. */
export function assertPathOutsideTrackedSourceTree(targetPath: string, label: string, repoRoot = RUNNER_REPO_ROOT): void {
  const absRoot = canonicalizePathForTreeCheck(repoRoot);
  const absTarget = canonicalizePathForTreeCheck(targetPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${sep}`)) return;
  const res = spawnSync('git', ['check-ignore', '-q', absTarget], { cwd: absRoot, stdio: 'ignore' });
  if (res.status !== 0) {
    throw new Error(`Refusing ${label} inside the repository at a non-gitignored path (${targetPath}): writes there mutate execution.source_tree.sha256 between pilot and counted runs. Place it outside the repo (for example under /tmp/...) or inside a gitignored directory (.budget/ or eval/reports/).`);
  }
}

/** Single-worker paid Stage-0 smoke into a fresh empty output dir (never invoked in keyless CI or tests). */
export async function runStage0Smoke(opts: {
  argv: readonly string[]; outputDir: string; model?: string; repeats?: number; seed?: number; gbrainSpec?: string;
  captureSourceTree?: () => SourceTreeIdentity;
}) {
  if (!opts.outputDir || !opts.outputDir.trim()) throw new Error('Stage-0 requires an explicit fresh --output <empty-dir>');
  if (existsSync(opts.outputDir) && readdirSync(opts.outputDir).length > 0) throw new Error(`Refusing to run Stage-0 into non-empty output directory: ${opts.outputDir}`);
  if (opts.argv.some(a => a === '--budget-usd' || a.startsWith('--budget-usd='))) {
    throw new Error('Refusing --budget-usd alongside --budget-run-id: open a ledger run with budget-ledger.ts open and join it with --paid --budget-run-id <id>.');
  }
  const seed = parseFiniteSeed(opts.seed ?? DEFAULT_CORPUS_SEED);
  const repeats = parseBoundedRepeats(opts.repeats ?? INVENTORY_PROACTIVE_DEFAULT_REPEATS);
  const model = opts.model ?? INVENTORY_PROACTIVE_DEFAULT_SUBJECT;
  const susp = suspendedModelProblem(model);
  if (susp) throw new Error(susp);
  requirePaidArm(opts.argv, { arm: INVENTORY_PROACTIVE_CATEGORY_STAGE0, estimateUsd: null });
  const budgetOpts = budgetOptionsFrom(opts.argv);
  const stage0Window = paidWindowArgs(opts.argv);
  if (bareModel(model).startsWith('particle-') && !stage0Window) {
    throw new WindowRefusal('stage0-smoke on particle-1 requires --paid-window <unit> and --window-cap-usd <n> from the granted paid window.');
  }
  if (stage0Window) {
    for (const cap of ledgerCaps(budgetOpts.ledgerPath, budgetOpts.runId ?? undefined)) {
      if (cap.usd === null) throw new WindowRefusal(`stage0-smoke: ${cap.label} is unknown, so it cannot be checked against paid window ${stage0Window.unit}`);
      if (cap.usd > stage0Window.cap_usd + 1e-9) throw new WindowRefusal(`stage0-smoke: ${cap.label} is above paid window ${stage0Window.unit}'s cap`);
    }
  }
  assertDirectMeteredEndpoints([model]);
  if (budgetOpts.budgetUsd !== null && budgetOpts.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
    throw new Error(`Stage-0 effective budget ($${budgetOpts.budgetUsd.toFixed(2)}) exceeds hard Stage-0 cap ($${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`);
  }
  if (budgetOpts.runId && existsSync(budgetOpts.ledgerPath)) {
    const joined = ledgerStatus({ ledgerPath: budgetOpts.ledgerPath, runId: budgetOpts.runId }).run;
    if (joined && joined.budget_usd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
      throw new Error(`Stage-0 joined ledger run ${budgetOpts.runId} budget ($${joined.budget_usd.toFixed(2)}) exceeds hard Stage-0 cap ($${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`);
    }
  }
  const corpus = buildVerifiedCorpus(seed);
  const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);
  const sourceTree = (opts.captureSourceTree ?? sourceTreeIdentity)();

  claimFreshOutputDir(opts.outputDir, { sourceTree });
  const receiptPath = join(opts.outputDir, 'receipt.json');
  const rawSessionsPath = join(opts.outputDir, 'raw-sessions.jsonl');
  const turnsCheckpointPath = join(opts.outputDir, 'turns-checkpoint.jsonl');
  if (existsSync(receiptPath)) throw new Error(`Refusing to overwrite existing receipt: ${receiptPath}`);

  await withHermeticEnv('invp-pre', async () => {
    const h = await buildHarborBrain(corpus, gut.root);
    try {
      await runKeylessBaseline(corpus, gut.root, h);
      await checkListPagesSuppressionSafe(corpus, gut.root, h);
      await runPlantedBugSelftest(corpus, gut.root, h);
    } finally { await h.cleanup(); }
  });

  const startedAt = new Date().toISOString();
  const { run: budgetRun, guard } = startPaidRun(
    INVENTORY_PROACTIVE_CATEGORY_STAGE0,
    paidRunBudgetOptions(budgetOpts, stage0Window?.cap_usd, STAGE0_HARD_BUDGET_CAP_USD),
  );
  const sessionsByArm: Record<ArmId, SessionScoreSummary[]> = { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] };
  const seenKeys = new Set<string>();
  let duplicateKeys = 0;
  let complete = false;
  let fatalError: unknown = null;
  let fatalFromInfraStop = false;
  let budgetSummary: RunSummary | null = null;
  let handle: HarborBrainHandle | null = null;
  try {
    if (budgetRun.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
      throw new Error(`Stage-0 joined/opened ledger budget ($${budgetRun.budgetUsd.toFixed(2)}) exceeds hard Stage-0 cap ($${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`);
    }
    if (bareModel(model).startsWith('particle-')) {
      await probeParticlePreflight(model);
    } else {
      const keys = requiredPreflightKeysFor(model);
      const ledgerPreflightFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? rewritePreflightUrlForLedger(input) : input instanceof URL ? new URL(rewritePreflightUrlForLedger(input.toString())) : input;
        const nextInit = rewriteAnthropicPreflightBody(url, init, model);
        return globalThis.fetch(url, nextInit);
      }) as unknown as typeof fetch;
      const preflight = await runProviderKeyPreflight({
        requiredKeys: keys.probed, requiredNonProbedKeys: keys.presence, allowEmptyKeys: keys.probed.length === 0, fetchImpl: ledgerPreflightFetch,
      });
      if (!preflight.ok) throw new Error(`Live provider key preflight failed for ${model}`);
    }

    handle = await buildHarborBrain(corpus, gut.root);
    outer: for (let r = 1; r <= repeats; r++) {
      for (const armId of INVENTORY_ARMS) {
        const sessionId = `${armId}-r${r}`;
        if (seenKeys.has(sessionId)) duplicateKeys++;
        seenKeys.add(sessionId);
        let slotIndex: number | null = null;
        const recordTurn = (turnRec: ScoredTurnRecord, partialSummary: SessionScoreSummary) => {
          if (slotIndex === null) { slotIndex = sessionsByArm[armId].length; sessionsByArm[armId].push(partialSummary); }
          else sessionsByArm[armId][slotIndex] = partialSummary;
          appendFileSync(turnsCheckpointPath, `${JSON.stringify({ recorded_at: new Date().toISOString(), session_id: sessionId, arm: armId, repeat: r, turn: turnRec })}\n`);
        };
        const result = await runInventorySession({
          handle, corpus, armId, model, repeat: r, sessionId, rawOutputPath: rawSessionsPath, abortOnInfraStop: true,
          onTurnComplete: recordTurn,
          onTurnAbort: (turnRec, partialSummary) => {
            recordTurn(turnRec, partialSummary);
            fatalFromInfraStop = true;
          },
        });
        if (slotIndex === null) sessionsByArm[armId].push(result.summary);
        else sessionsByArm[armId][slotIndex] = result.summary;
        const infraTurn = result.summary.turns.find(t => INFRA_STOPS.has(t.stop));
        if (infraTurn) {
          fatalError = new Error(`Stage-0 aborted after provider/infra stop on ${sessionId} turn ${infraTurn.turn_index}: stop=${infraTurn.stop}${infraTurn.error ? ` (${infraTurn.error})` : ''}`);
          fatalFromInfraStop = true;
          break outer;
        }
      }
    }
    if (!fatalError) complete = true;
  } catch (err) {
    fatalError = err;
  } finally {
    if (handle) await handle.cleanup();
    budgetSummary = budgetRun.close({ finish: complete && budgetRun.participant === null });
    guard.uninstall();
  }

  const built = buildStage0Receipt({
    model, repeats, seed, corpusSha256: corpus.corpus_sha256, startedAt,
    product: productIdentityFor(gut), sourceTree, sessionsByArm, duplicateKeys, budgetSummary,
    rawSessionsFile: existsSync(rawSessionsPath) ? 'raw-sessions.jsonl' : undefined, fatalError, fatalFromInfraStop,
  });
  if (existsSync(receiptPath)) throw new Error(`Refusing to overwrite existing receipt: ${receiptPath}`);
  writeReceipt(receiptPath, built.receipt);
  if (fatalError) throw sanitizeThrownError(fatalError);
  return { receiptPath, arms: built.arms, verdict: built.verdict };
}

export interface CountedModelReport {
  model: string;
  arms: Record<ArmId, ArmAggregateSummary>;
  verdict: TailEphemeralGateVerdict;
  provider_metadata: ProviderMetadataSummary;
  sessions: Record<ArmId, SessionScoreSummary[]>;
}

export function buildCountedConfirmationReceipt(params: {
  models: readonly string[]; repeats: number; seed: number; corpusSha256: string; startedAt: string;
  pilot: boolean; concurrency: number;
  preregistration: Attestation;
  product: ReturnType<typeof productIdentityFor>;
  sessionsByModel: Record<string, Record<ArmId, SessionScoreSummary[]>>;
  attemptsByModel: Record<string, ProviderAttemptSummary[]>;
  sourceTree?: SourceTreeIdentity; claimOutputDir?: string;
  duplicateKeys?: number;
  budgetSummary?: (Pick<RunSummary, 'actual_usd' | 'input_tokens' | 'output_tokens'> & { charged_reservations?: number }) | null;
  budgetRunId?: string; budgetUsd?: number; paidWindow?: string;
  rawSessionsFile?: string; workerErrors?: ProbeError[]; fatalError?: unknown;
}): {
  receipt: Receipt;
  byModel: Record<string, CountedModelReport>;
  pooledArms: Record<ArmId, ArmAggregateSummary>;
  pooledVerdict: TailEphemeralGateVerdict;
  allModelsPassed: boolean;
} {
  const byModel: Record<string, CountedModelReport> = {};
  const pooledSessions: Record<ArmId, SessionScoreSummary[]> = {
    arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [],
  };
  const errors: ProbeError[] = (params.workerErrors ?? []).map(e => ({ ...e, message: scrubAttemptError(e.message) }));
  const seenErrorProbes = new Set(errors.map(e => e.probe_id));
  const seenRecordedSessions = new Set<string>();
  let recordedDuplicates = 0;
  let scoredTurns = 0;
  let exactTotal = 0;
  let attemptedTurns = 0;
  const rawCharged = params.budgetSummary?.charged_reservations;
  const chargedReservations: number | null = (typeof rawCharged === 'number' && Number.isSafeInteger(rawCharged) && rawCharged >= 0)
    ? rawCharged
    : null;
  if (chargedReservations === null) {
    const probeId = 'counted-confirmation-billing';
    if (!seenErrorProbes.has(probeId)) {
      seenErrorProbes.add(probeId);
      errors.push({
        probe_id: probeId,
        origin: 'dependency',
        message: 'missing ledger budgetSummary.charged_reservations; refusing counted cost verdict without ledger reconciliation',
      });
    }
  } else if (chargedReservations > 0) {
    const probeId = 'counted-confirmation-billing';
    if (!seenErrorProbes.has(probeId)) {
      seenErrorProbes.add(probeId);
      errors.push({
        probe_id: probeId,
        origin: 'dependency',
        message: `unreconciled retried reservation(s) in ledger (charged_reservations=${chargedReservations}); refusing counted cost verdict`,
      });
    }
  }

  for (const model of params.models) {
    const modelSessions = params.sessionsByModel[model] ?? {
      arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [],
    };
    let modelDuplicates = 0;
    const seenModelSessions = new Set<string>();
    const arms: Record<ArmId, ArmAggregateSummary> = {
      arm0_cold_start: summarizeArm('arm0_cold_start', modelSessions.arm0_cold_start),
      arm1_proactive_tail: summarizeArm('arm1_proactive_tail', modelSessions.arm1_proactive_tail),
      arm2_proactive_prefix_mutating: summarizeArm('arm2_proactive_prefix_mutating', modelSessions.arm2_proactive_prefix_mutating),
    };
    for (const armId of INVENTORY_ARMS) {
      pooledSessions[armId].push(...modelSessions[armId]);
      for (const s of modelSessions[armId]) {
        if (seenModelSessions.has(s.session_id)) modelDuplicates++;
        seenModelSessions.add(s.session_id);
        if (seenRecordedSessions.has(s.session_id)) recordedDuplicates++;
        seenRecordedSessions.add(s.session_id);
        for (const t of s.turns) {
          attemptedTurns++;
          if (INFRA_STOPS.has(t.stop)) {
            const probeId = `${s.session_id}/turn-${t.turn_index}`;
            if (!seenErrorProbes.has(probeId)) {
              seenErrorProbes.add(probeId);
              errors.push({
                probe_id: probeId,
                origin: t.stop === 'harness_error' ? 'harness' : 'dependency',
                message: `stop=${t.stop}${t.error ? ` (${t.error})` : ''}`,
              });
            }
          } else {
            const missingUsage = isMissingBillingUsage(t);
            if (missingUsage) {
              const probeId = `${s.session_id}/turn-${t.turn_index}`;
              if (!seenErrorProbes.has(probeId)) {
                seenErrorProbes.add(probeId);
                errors.push({
                  probe_id: probeId,
                  origin: 'dependency',
                  message: 'missing_billing_usage (provider response omitted usage or billed zero USD)',
                });
              }
            } else {
              scoredTurns++;
              if (t.answer.exact_match) exactTotal++;
            }
          }
        }
      }
    }
    const verdict = evaluateTailEphemeralGate(arms, (params.duplicateKeys ?? 0) + modelDuplicates, {
      expectedRepeats: params.repeats,
      unreconciledReservations: chargedReservations,
      sessionsByArm: modelSessions,
    });
    byModel[model] = {
      model, arms, verdict,
      provider_metadata: summarizeProviderMetadata(params.attemptsByModel[model] ?? []),
      sessions: modelSessions,
    };
  }
  if (params.fatalError && errors.length === 0) {
    errors.push({
      probe_id: 'counted-confirmation-loop',
      origin: 'harness',
      message: scrubAttemptError(params.fatalError instanceof Error ? params.fatalError.message : String(params.fatalError)),
    });
  }

  const pooledArms: Record<ArmId, ArmAggregateSummary> = {
    arm0_cold_start: summarizeArm('arm0_cold_start', pooledSessions.arm0_cold_start),
    arm1_proactive_tail: summarizeArm('arm1_proactive_tail', pooledSessions.arm1_proactive_tail),
    arm2_proactive_prefix_mutating: summarizeArm('arm2_proactive_prefix_mutating', pooledSessions.arm2_proactive_prefix_mutating),
  };
  const totalDuplicates = (params.duplicateKeys ?? 0) + recordedDuplicates;
  const pooledVerdict = evaluateTailEphemeralGate(pooledArms, totalDuplicates, {
    expectedRepeats: params.repeats * params.models.length,
    unreconciledReservations: chargedReservations,
    sessionsByArm: pooledSessions,
  });
  const passedModels = params.models.filter(m => byModel[m]!.verdict.passed);
  const everyModelPassed = params.models.length > 0 && passedModels.length === params.models.length;
  const allModelsPassed = everyModelPassed && pooledVerdict.passed;
  const anyArm1PrefixMutation = !pooledVerdict.gates.arm1_zero_prefix_mutations;
  const verdictBasis = allModelsPassed
    ? 'go_all_models_and_pooled'
    : anyArm1PrefixMutation
      ? 'nogo_arm1_prefix_mutation'
      : passedModels.length === 0
        ? 'nogo_no_models_passed'
        : everyModelPassed && !pooledVerdict.passed
          ? 'partial_all_models_pooled_failed'
          : 'partial_model_subset';
  const countedVerdict: ReceiptVerdict = allModelsPassed
    ? 'pass'
    : (!anyArm1PrefixMutation && passedModels.length > 0)
      ? 'partial'
      : 'fail';
  const totalTurns = params.models.length * params.repeats * INVENTORY_ARMS.length * 3;
  const hasErrors = errors.length > 0 || scoredTurns < totalTurns || totalDuplicates > 0 || chargedReservations !== 0;
  const matchesFullPrereg = params.repeats === INVENTORY_PROACTIVE_COUNTED_REPEATS
    && params.seed === DEFAULT_CORPUS_SEED
    && params.corpusSha256 === PINNED_DEFAULT_CORPUS_SHA256
    && params.models.length === INVENTORY_PROACTIVE_FRONTIER_ROSTER.length
    && INVENTORY_PROACTIVE_FRONTIER_ROSTER.every(m => params.models.includes(m));
  const armUsage = sumUsage(Object.values(pooledArms).map(a => a.usage));
  const armUsd = Object.values(pooledArms).reduce((s, a) => s + a.total_usd, 0);
  const topUsd = params.budgetSummary ? Math.max(armUsd, params.budgetSummary.actual_usd) : armUsd;
  const topIn = params.budgetSummary ? Math.max(armUsage.total_input, params.budgetSummary.input_tokens) : armUsage.total_input;
  const topOut = params.budgetSummary ? Math.max(armUsage.output, params.budgetSummary.output_tokens) : armUsage.output;

  const receipt: Receipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: INVENTORY_PROACTIVE_CATEGORY_COUNTED,
    run_status: hasErrors ? 'error' : 'completed',
    ...(hasErrors ? {} : { verdict: countedVerdict }),
    n_total: totalTurns,
    n_scored: scoredTurns,
    completion_rate: totalTurns > 0 ? scoredTurns / totalTurns : 0,
    errors,
    publishable: !params.pilot && !hasErrors && matchesFullPrereg,
    gbrain_version: params.product.version ?? gbrainVersion(),
    gbrain_pin: gbrainPin(),
    resolved_config: {
      pilot: params.pilot,
      models: [...params.models],
      repeats: params.repeats,
      concurrency: params.concurrency,
      seed: params.seed,
      arms: INVENTORY_ARMS,
      preregistration: params.preregistration,
      ...(params.budgetRunId ? { budget_run_id: params.budgetRunId } : {}),
      ...(params.budgetUsd !== undefined ? { budget_usd: params.budgetUsd } : {}),
      ...(params.paidWindow ? { paid_window: params.paidWindow } : {}),
    },
    hashes: { corpus_sha256: params.corpusSha256 },
    started_at: params.startedAt,
    finished_at: new Date().toISOString(),
    execution: {
      source_tree: params.sourceTree ?? (params.claimOutputDir ? readClaimedSourceTree(params.claimOutputDir) : sourceTreeIdentity()),
      product: params.product,
    },
    accounting: {
      planned: totalTurns,
      attempted: Math.min(totalTurns, Math.max(attemptedTurns, scoredTurns + errors.length)),
      scored: scoredTurns,
      errors: Math.min(totalTurns - scoredTurns, errors.length),
      misses: Math.max(0, scoredTurns - exactTotal),
      source: 'runner',
    },
    cost: {
      usd: topUsd,
      input_tokens: topIn,
      output_tokens: topOut,
      basis: params.budgetSummary ? 'participant ledger summary (includes preflight)' : 'normalized provider usage via q1/usage.ts',
    },
    delivered_tokens: { tokens: armUsage.total_input + armUsage.output, basis: 'normalized provider usage via q1/usage.ts' },
    data: {
      schema: INVENTORY_PROACTIVE_SCHEMA,
      pilot: params.pilot,
      preregistration: params.preregistration,
      ...(params.rawSessionsFile ? { raw_sessions_file: params.rawSessionsFile } : {}),
      by_model: byModel,
      pooled_arms: pooledArms,
      pooled_verdict: pooledVerdict,
      passed_models: passedModels,
      every_model_passed: everyModelPassed,
      pooled_passed: pooledVerdict.passed,
      all_models_passed: allModelsPassed,
      verdict_basis: verdictBasis,
      charged_reservations: chargedReservations,
    },
  };
  return { receipt, byModel, pooledArms, pooledVerdict, allModelsPassed };
}

/**
 * Counted multi-model confirmation runner for 2026-12-10-inventory-proactive-v060833 (GST-5809).
 * Attests the preregistration, runs keyless baseline + checkListPagesSuppressionSafe + planted-bug selftest,
 * runs 1-call live key preflight per model under PaidRequestGuard, executes paired sessions with bounded
 * Promise.allSettled concurrency (<= 4), and persists Particle req.sent + resp.meta.weight_version.
 */
/** Fail-closed verification that the loaded gbrain build matches the frozen preregistration registry entry before paid spend. */
export function assertCountedBuildMatchesRegistry(
  product: ReturnType<typeof productIdentityFor>,
  entryId: string = INVENTORY_PROACTIVE_CATEGORY_COUNTED,
  cwd: string = process.cwd(),
): { gbrain_pin: string; gbrain_version: string; gbrain_package_sha256: string } {
  const entry = loadManifest(cwd).find(e => e.id === entryId) as (Record<string, unknown> | undefined);
  if (!entry) throw new Error(`Missing preregistration registry entry "${entryId}" in docs/benchmarks/preregistrations.d/`);
  const attestedPin = typeof entry.gbrain_pin === 'string' ? entry.gbrain_pin : '';
  const attestedVersion = typeof entry.gbrain_version === 'string' ? entry.gbrain_version : '';
  const attestedPkgSha = typeof entry.gbrain_package_sha256 === 'string' ? entry.gbrain_package_sha256 : '';
  const shaMatch = /#([0-9a-f]{7,40})$/i.exec(attestedPin);
  const attestedSha = shaMatch ? shaMatch[1]!.toLowerCase() : null;
  if (!attestedPin || !attestedSha) throw new Error(`Registry entry ${entryId} is missing a commit SHA in gbrain_pin (${JSON.stringify(attestedPin)})`);
  if (!attestedVersion) throw new Error(`Registry entry ${entryId} is missing required gbrain_version`);
  if (!attestedPkgSha) throw new Error(`Registry entry ${entryId} is missing required gbrain_package_sha256`);
  if (!product.version || product.version !== attestedVersion) {
    throw new Error(`Loaded gbrain version mismatch against ${entryId}: attested ${attestedVersion}, loaded ${String(product.version)}`);
  }
  const declaredSha = product.declared_sha?.toLowerCase() ?? null;
  const loadedHead = product.loaded_git_head?.toLowerCase() ?? null;
  const validHexSha = /^[0-9a-f]{7,40}$/;
  if (!declaredSha && !loadedHead) {
    throw new Error(`Loaded gbrain build lacks declared_sha and loaded_git_head; refusing to verify against ${entryId}`);
  }
  if (declaredSha && !validHexSha.test(declaredSha)) {
    throw new Error(`Loaded gbrain declared_sha is malformed or too short against ${entryId}: got ${JSON.stringify(declaredSha)}`);
  }
  if (loadedHead && !validHexSha.test(loadedHead)) {
    throw new Error(`Loaded gbrain loaded_git_head is malformed or too short against ${entryId}: got ${JSON.stringify(loadedHead)}`);
  }
  if (declaredSha && !declaredSha.startsWith(attestedSha) && !attestedSha.startsWith(declaredSha)) {
    throw new Error(`Loaded gbrain declared_sha mismatch against ${entryId}: attested ${attestedSha}, got ${declaredSha}`);
  }
  if (loadedHead && !loadedHead.startsWith(attestedSha) && !attestedSha.startsWith(loadedHead)) {
    throw new Error(`Loaded gbrain loaded_git_head mismatch against ${entryId}: attested ${attestedSha}, got ${loadedHead}`);
  }
  if (!product.package_sha256 || product.package_sha256 !== attestedPkgSha) {
    throw new Error(`Loaded gbrain package_sha256 mismatch against ${entryId}: attested ${attestedPkgSha}, loaded ${String(product.package_sha256)}`);
  }
  return { gbrain_pin: attestedPin, gbrain_version: attestedVersion, gbrain_package_sha256: attestedPkgSha };
}

const DIRECT_PROVIDER_BASE_URL_ENVS: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_BASE_URL',
  gemini: 'GEMINI_OPENAI_BASE_URL',
  particle: 'PARTICLE_BASE_URL',
  openai: 'OPENAI_BASE_URL',
};

/** Refuse loopback or non-HTTPS provider base-URL overrides so an inherited local forwarding relay cannot bypass the in-process PaidRequestGuard. */
export function assertDirectMeteredEndpoints(
  models: readonly string[],
  env: Record<string, string | undefined> = process.env,
): void {
  const checked = new Set<string>();
  for (const model of models) {
    const b = bareModel(model);
    const providerKey = b.startsWith('claude') ? 'anthropic'
      : b.startsWith('gemini-') ? 'gemini'
      : b.startsWith('particle-') ? 'particle'
      : 'openai';
    const envName = DIRECT_PROVIDER_BASE_URL_ENVS[providerKey]!;
    if (checked.has(envName)) continue;
    checked.add(envName);
    const raw = env[envName]?.trim();
    if (!raw) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Refusing invalid ${envName} URL for paid execution; clear or fix ${envName}.`);
    }
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    const bareHost = host.replace(/^\[|\]$/g, '');
    const isLoopback = bareHost === 'localhost'
      || bareHost.endsWith('.localhost')
      || bareHost === '0.0.0.0'
      || bareHost === '::1'
      || bareHost === '::'
      || /^127\./.test(bareHost)
      || /^::ffff:127\./.test(bareHost)
      || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bareHost)
      || bareHost === '::ffff:0.0.0.0'
      || bareHost === '::ffff:0:0'
      || bareHost.endsWith('.local');
    if (isLoopback || parsed.protocol !== 'https:') {
      throw new Error(`Refusing unmetered/loopback ${envName} override (${parsed.origin}) in counted-confirmation; clear ${envName} so PaidRequestGuard meters the direct HTTPS provider endpoint.`);
    }
  }
}

const EXPECTED_PILOT_TURN_IDS = new Set<string>(['active_inventory', 'audit_and_supersession', 'recent_arrivals']);

/** Verify that the mandatory separate 1-repeat pilot receipt passed for the exact same build, corpus, model roster, zero Arm 1 warm prefix mutations, and dedicated <=10% pilot ledger run before launching a full counted run. */
export function verifyPilotReceiptForCounted(
  pilotReceiptPath: string,
  expected: {
    models: readonly string[];
    gbrainVersion: string;
    corpusSha256: string;
    declaredSha?: string;
    packageSha256?: string;
    countedBudgetRunId?: string;
    countedBudgetUsd?: number;
    paidWindowCapUsd?: number;
    sourceTreeGitHead?: string | null;
    sourceTreeSha256?: string | null;
  },
): void {
  if (!pilotReceiptPath || !pilotReceiptPath.trim()) {
    throw new Error('counted-confirmation requires --pilot-receipt <path> proving the mandatory 1-repeat pilot completed cleanly before scaling.');
  }
  if (!existsSync(pilotReceiptPath)) {
    throw new Error(`Missing mandatory pilot receipt at ${pilotReceiptPath}; run --mode counted-confirmation --pilot first.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(pilotReceiptPath, 'utf8'));
  } catch (err) {
    throw new Error(`Unreadable pilot receipt at ${pilotReceiptPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const violations = validateReceipt(raw);
  if (violations.length > 0) {
    throw new Error(`Invalid pilot receipt at ${pilotReceiptPath}: ${violations.join('; ')}`);
  }
  const r = raw as Receipt;
  if (r.category !== INVENTORY_PROACTIVE_CATEGORY_COUNTED) {
    throw new Error(`Pilot receipt category mismatch: expected ${INVENTORY_PROACTIVE_CATEGORY_COUNTED}, got ${r.category}`);
  }
  if (r.run_status !== 'completed') {
    throw new Error(`Pilot receipt did not complete cleanly (run_status=${r.run_status}); repair before scaling to counted repeats.`);
  }
  const cfg = (r.resolved_config ?? {}) as { pilot?: unknown; repeats?: unknown; models?: unknown; budget_run_id?: unknown; budget_usd?: unknown };
  if (cfg.pilot !== true || cfg.repeats !== 1) {
    throw new Error(`Pilot receipt must record pilot=true and repeats=1 (got pilot=${String(cfg.pilot)}, repeats=${String(cfg.repeats)}).`);
  }
  if (r.gbrain_version !== expected.gbrainVersion) {
    throw new Error(`Pilot receipt gbrain_version mismatch: expected ${expected.gbrainVersion}, got ${r.gbrain_version}`);
  }
  const pilotProduct = r.execution?.product as { declared_sha?: string | null; loaded_git_head?: string | null; package_sha256?: string | null } | undefined;
  if (expected.declaredSha) {
    const expSha = expected.declaredSha.toLowerCase();
    const validHexSha = /^[0-9a-f]{7,40}$/;
    const pilotDeclared = pilotProduct?.declared_sha?.toLowerCase() ?? null;
    const pilotLoaded = pilotProduct?.loaded_git_head?.toLowerCase() ?? null;
    if (!pilotDeclared && !pilotLoaded) {
      throw new Error('Pilot receipt execution.product lacks declared_sha and loaded_git_head');
    }
    if (pilotDeclared && (!validHexSha.test(pilotDeclared) || (!pilotDeclared.startsWith(expSha) && !expSha.startsWith(pilotDeclared)))) {
      throw new Error(`Pilot receipt declared_sha mismatch: expected ${expSha}, got ${pilotDeclared}`);
    }
    if (pilotLoaded && (!validHexSha.test(pilotLoaded) || (!pilotLoaded.startsWith(expSha) && !expSha.startsWith(pilotLoaded)))) {
      throw new Error(`Pilot receipt loaded_git_head mismatch: expected ${expSha}, got ${pilotLoaded}`);
    }
  }
  if (expected.packageSha256 && pilotProduct?.package_sha256 !== expected.packageSha256) {
    throw new Error(`Pilot receipt package_sha256 mismatch: expected ${expected.packageSha256}, got ${String(pilotProduct?.package_sha256)}`);
  }
  if (r.hashes?.corpus_sha256 !== expected.corpusSha256) {
    throw new Error(`Pilot receipt corpus_sha256 mismatch: expected ${expected.corpusSha256}, got ${String(r.hashes?.corpus_sha256)}`);
  }
  const pilotSourceTree = r.execution?.source_tree as { git_head?: string | null; sha256?: string | null } | undefined;
  if (expected.sourceTreeGitHead !== undefined) {
    const expectedHead = typeof expected.sourceTreeGitHead === 'string' ? expected.sourceTreeGitHead.trim().toLowerCase() : '';
    if (!expectedHead) {
      throw new Error('Cannot verify pilot execution.source_tree.git_head: current run git_head is missing or null.');
    }
    const pilotHead = typeof pilotSourceTree?.git_head === 'string' ? pilotSourceTree.git_head.trim().toLowerCase() : '';
    if (!pilotHead || pilotHead !== expectedHead) {
      throw new Error(`Pilot receipt execution.source_tree.git_head mismatch: expected ${expectedHead}, got ${String(pilotSourceTree?.git_head ?? null)}`);
    }
  }
  if (expected.sourceTreeSha256 !== undefined) {
    const expectedTreeSha = typeof expected.sourceTreeSha256 === 'string' ? expected.sourceTreeSha256.trim() : '';
    if (!expectedTreeSha) {
      throw new Error('Cannot verify pilot execution.source_tree.sha256: current run source_tree.sha256 is missing or null.');
    }
    const pilotTreeSha = typeof pilotSourceTree?.sha256 === 'string' ? pilotSourceTree.sha256.trim() : '';
    if (!pilotTreeSha || pilotTreeSha !== expectedTreeSha) {
      throw new Error(`Pilot receipt execution.source_tree.sha256 mismatch: expected ${expectedTreeSha}, got ${String(pilotSourceTree?.sha256 ?? null)} (keep ledger and output directories outside the repo or under gitignored paths such as .budget/ or eval/reports/)`);
    }
  }
  const pilotModels = Array.isArray(cfg.models) ? cfg.models.map(String) : [];
  const missingModels = expected.models.filter(m => !pilotModels.includes(m));
  if (missingModels.length > 0) {
    throw new Error(`Pilot receipt does not cover requested model(s): ${missingModels.join(', ')}`);
  }
  const data = (r.data ?? {}) as Record<string, unknown>;
  if (!Number.isSafeInteger(data.charged_reservations) || (data.charged_reservations as number) !== 0) {
    throw new Error(`Pilot receipt recorded missing or non-zero charged_reservations (${String(data.charged_reservations)}); repair before scaling.`);
  }
  const byModel = data.by_model as Record<string, CountedModelReport> | undefined;
  if (!byModel || typeof byModel !== 'object') {
    throw new Error('Pilot receipt is missing data.by_model readiness metrics');
  }
  const seenPilotSessionIds = new Set<string>();
  for (const m of expected.models) {
    const rep = byModel[m];
    const arm1 = rep?.arms?.arm1_proactive_tail;
    if (!rep || !arm1) {
      throw new Error(`Pilot receipt is missing Arm 1 readiness report for ${m}`);
    }
    const attemptCount = rep.provider_metadata?.attempt_count;
    if (!Number.isSafeInteger(attemptCount) || (attemptCount as number) <= 0) {
      throw new Error(`Pilot receipt is missing or has zero provider_metadata.attempt_count (${String(attemptCount)}) for ${m}; repair before scaling.`);
    }
    if (rep.verdict?.gates?.all_sessions_complete !== true) {
      throw new Error(`Pilot receipt has incomplete sessions for ${m}; repair before scaling.`);
    }
    if (rep.verdict?.gates?.all_billed_turns_have_usage !== true) {
      throw new Error(`Pilot receipt is missing billed usage for ${m}; repair before scaling.`);
    }
    if (!rep.sessions || typeof rep.sessions !== 'object') {
      throw new Error(`Pilot receipt is missing sessions map for ${m}; repair before scaling.`);
    }
    for (const armId of INVENTORY_ARMS) {
      const armSessions = rep.sessions[armId];
      if (!Array.isArray(armSessions) || armSessions.length !== 1) {
        throw new Error(`Pilot receipt must contain exactly 1 session for ${m} / ${armId} (got ${Array.isArray(armSessions) ? armSessions.length : 'missing'}); repair before scaling.`);
      }
      const sess = armSessions[0]!;
      if (sess.arm !== armId || sess.model !== m || sess.repeat !== 1) {
        throw new Error(`Pilot receipt session identity mismatch for ${m} / ${armId} (got model=${String(sess.model)}, arm=${String(sess.arm)}, repeat=${String(sess.repeat)}); repair before scaling.`);
      }
      const sid = typeof sess.session_id === 'string' ? sess.session_id.trim() : '';
      if (!sid || seenPilotSessionIds.has(sid)) {
        throw new Error(`Pilot receipt has missing or duplicate session_id (${String(sess.session_id)}) for ${m} / ${armId}; repair before scaling.`);
      }
      seenPilotSessionIds.add(sid);
      if (armId === 'arm1_proactive_tail') {
        if (!Number.isSafeInteger(sess.warm_steps) || sess.warm_steps <= 0) {
          throw new Error(`Pilot receipt Arm 1 session for ${m} recorded invalid or zero Arm 1 warm_steps (${String(sess.warm_steps)}); repair before scaling.`);
        }
        if (!Number.isSafeInteger(sess.prefix_sha256_mutated_steps) || sess.prefix_sha256_mutated_steps !== 0) {
          throw new Error(`Pilot receipt Arm 1 session for ${m} recorded invalid or non-zero Arm 1 warm prefix mutation(s) (${String(sess.prefix_sha256_mutated_steps)}); repair before scaling.`);
        }
      }
      if (!Array.isArray(sess.turns) || sess.turns.length !== 3) {
        throw new Error(`Pilot receipt session for ${m} / ${armId} must have exactly 3 turns (got ${Array.isArray(sess.turns) ? sess.turns.length : 'missing'}); repair before scaling.`);
      }
      const seenTurnIndices = new Set<number>();
      const seenTurnIds = new Set<string>();
      for (const t of sess.turns) {
        if (!t || typeof t !== 'object' || INFRA_STOPS.has(t.stop)) {
          throw new Error(`Pilot receipt session for ${m} / ${armId} contains an infrastructure-stopped or invalid turn (stop=${String(t?.stop)}); repair before scaling.`);
        }
        if (!Number.isSafeInteger(t.turn_index) || t.turn_index < 1 || t.turn_index > 3 || seenTurnIndices.has(t.turn_index)) {
          throw new Error(`Pilot receipt session for ${m} / ${armId} does not have 3 distinct turn indices (saw ${String(t.turn_index)}); repair before scaling.`);
        }
        seenTurnIndices.add(t.turn_index);
        if (typeof t.turn_id !== 'string' || !EXPECTED_PILOT_TURN_IDS.has(t.turn_id) || seenTurnIds.has(t.turn_id)) {
          throw new Error(`Pilot receipt session for ${m} / ${armId} does not have 3 distinct expected turn IDs (saw ${String(t.turn_id)}); repair before scaling.`);
        }
        seenTurnIds.add(t.turn_id);
        if (isMissingBillingUsage(t)) {
          throw new Error(`Pilot receipt has missing or incomplete per-step billed usage for ${m} / ${armId} turn ${t.turn_index}; repair before scaling.`);
        }
      }
    }
    if (rep.verdict?.gates?.no_unreconciled_reservations !== true) {
      throw new Error(`Pilot receipt has missing or failed no_unreconciled_reservations gate for ${m}; repair before scaling.`);
    }
    if (!Number.isSafeInteger(arm1.warm_steps) || arm1.warm_steps <= 0) {
      throw new Error(`Pilot receipt recorded invalid or zero Arm 1 warm_steps (${String(arm1.warm_steps)}) for ${m}; prefix invariance was not exercised.`);
    }
    if (!Number.isSafeInteger(arm1.prefix_sha256_mutated_steps) || arm1.prefix_sha256_mutated_steps !== 0) {
      throw new Error(`Pilot receipt recorded invalid or non-zero Arm 1 warm prefix mutation(s) (${String(arm1.prefix_sha256_mutated_steps)}) for ${m}; repair before scaling to counted repeats.`);
    }
  }
  if (expected.countedBudgetRunId) {
    const pilotRunId = typeof cfg.budget_run_id === 'string' ? cfg.budget_run_id.trim() : '';
    if (!pilotRunId) {
      throw new Error('Pilot receipt is missing resolved_config.budget_run_id; pilot must be bound to its own dedicated ledger run.');
    }
    if (pilotRunId === expected.countedBudgetRunId) {
      throw new Error(`Pilot receipt reused counted ledger run ${expected.countedBudgetRunId}; pilot must run under a separate dedicated <=10% ledger run.`);
    }
  }
  if (expected.countedBudgetUsd !== undefined) {
    const maxPilotUsd = Math.min(PILOT_MAX_BUDGET_USD, expected.countedBudgetUsd * PILOT_MAX_BUDGET_FRACTION);
    const pilotBudgetUsd = typeof cfg.budget_usd === 'number' ? cfg.budget_usd : Number.NaN;
    if (!Number.isFinite(pilotBudgetUsd) || pilotBudgetUsd <= 0) {
      throw new Error('Pilot receipt is missing resolved_config.budget_usd; cannot verify <=10% pilot budget ceiling.');
    }
    if (pilotBudgetUsd > maxPilotUsd + 1e-9) {
      throw new Error(`Pilot ledger cap ($${pilotBudgetUsd.toFixed(2)}) exceeds allowed pilot ceiling ($${maxPilotUsd.toFixed(2)}, min($${PILOT_MAX_BUDGET_USD}, 10% of counted cap)).`);
    }
    const pilotSpentUsd = typeof r.cost?.usd === 'number' ? r.cost.usd : Number.NaN;
    if (!Number.isFinite(pilotSpentUsd) || pilotSpentUsd <= 0) {
      throw new Error('Pilot receipt is missing finite positive cost.usd; cannot verify pilot spend ceiling.');
    }
    if (pilotSpentUsd > maxPilotUsd + 1e-9) {
      throw new Error(`Pilot spend ($${pilotSpentUsd.toFixed(2)}) exceeds allowed pilot ceiling ($${maxPilotUsd.toFixed(2)}, min($${PILOT_MAX_BUDGET_USD}, 10% of counted cap)).`);
    }
    if (expected.paidWindowCapUsd !== undefined && pilotSpentUsd + expected.countedBudgetUsd > expected.paidWindowCapUsd + 1e-9) {
      throw new Error(`Combined pilot spend ($${pilotSpentUsd.toFixed(2)}) plus counted run cap ($${expected.countedBudgetUsd.toFixed(2)}) exceeds paid window cap ($${expected.paidWindowCapUsd.toFixed(2)}); reuse one window-capped ledger or partition caps within the window.`);
    }
  }
}

export async function runCountedConfirmation(opts: {
  argv: readonly string[];
  outputDir: string;
  models?: readonly string[];
  repeats?: number;
  concurrency?: number;
  pilot?: boolean;
  pilotReceiptPath?: string;
  seed?: number;
  gbrainSpec?: string;
  preregPath?: string;
  captureSourceTree?: () => SourceTreeIdentity;
  attestFn?: (path: string) => Attestation;
}) {
  if (!opts.outputDir || !opts.outputDir.trim()) throw new Error('counted-confirmation requires an explicit fresh --output <empty-dir>');
  if (existsSync(opts.outputDir) && readdirSync(opts.outputDir).length > 0) {
    throw new Error(`Refusing to run counted-confirmation into non-empty output directory: ${opts.outputDir}`);
  }
  if (opts.argv.some(a => a === '--budget-usd' || a.startsWith('--budget-usd='))) {
    throw new Error('Refusing --budget-usd alongside --budget-run-id: open a ledger run with budget-ledger.ts open and join it with --paid --budget-run-id <id>.');
  }
  const seed = parseFiniteSeed(opts.seed ?? DEFAULT_CORPUS_SEED);
  if (seed !== DEFAULT_CORPUS_SEED) {
    throw new Error(`Refusing non-preregistered seed ${seed} for counted-confirmation; preregistration binds seed ${DEFAULT_CORPUS_SEED}.`);
  }
  const pilot = opts.pilot === true;
  const repeats = parseBoundedRepeats(opts.repeats ?? (pilot ? 1 : INVENTORY_PROACTIVE_COUNTED_REPEATS));
  if (pilot && repeats !== 1) {
    throw new Error(`Refusing --pilot with --repeats ${repeats}; pilot must run exactly 1 repeat per arm (<=10% of the counted wave).`);
  }
  if (!pilot && repeats !== INVENTORY_PROACTIVE_COUNTED_REPEATS) {
    throw new Error(`Refusing counted-confirmation with --repeats ${repeats}; preregistration requires ${INVENTORY_PROACTIVE_COUNTED_REPEATS} repeats (or pass --pilot for the 1-repeat pilot).`);
  }
  const concurrency = parseBoundedConcurrency(opts.concurrency ?? INVENTORY_PROACTIVE_DEFAULT_CONCURRENCY);
  const models = parseFrontierModels(opts.models);
  const preregPath = opts.preregPath ?? INVENTORY_PROACTIVE_COUNTED_PREREG;
  requirePaidArm(opts.argv, { arm: INVENTORY_PROACTIVE_CATEGORY_COUNTED, estimateUsd: null });
  const budgetOpts = budgetOptionsFrom(opts.argv);
  if (!budgetOpts.runId) throw new Error('counted-confirmation requires --budget-run-id <id> from an opened budget-ledger.ts run');
  if (!existsSync(budgetOpts.ledgerPath)) {
    throw new Error(`Missing budget ledger at ${budgetOpts.ledgerPath}; open a ledger run before starting counted-confirmation.`);
  }
  const status = ledgerStatus({ ledgerPath: budgetOpts.ledgerPath, runId: budgetOpts.runId });
  const existingRun = status.run;
  if (!existingRun) throw new Error(`Unknown --budget-run-id "${budgetOpts.runId}" in ledger; open the ledger run before starting counted-confirmation.`);

  const includesParticle = models.some(m => bareModel(m).startsWith('particle-'));
  const paidWindow = paidWindowArgs(opts.argv);
  if (includesParticle && !paidWindow) {
    throw new WindowRefusal('counted-confirmation includes particle:particle-1, so it requires --paid-window <unit> and --window-cap-usd <n> from the granted paid window.');
  }
  if (paidWindow) {
    for (const cap of ledgerCaps(budgetOpts.ledgerPath, budgetOpts.runId)) {
      if (cap.usd === null) throw new WindowRefusal(`counted-confirmation: ${cap.label} is unknown, so it cannot be checked against paid window ${paidWindow.unit}`);
      if (cap.usd > paidWindow.cap_usd + 1e-9) throw new WindowRefusal(`counted-confirmation: ${cap.label} is above paid window ${paidWindow.unit}'s cap; a run's cap never exceeds its window`);
    }
  }
  let pilotRunBudgetMaxUsd: number | undefined;
  if (pilot) {
    if (existingRun.committed_usd > 0) {
      throw new Error(`Refusing --pilot on ledger run ${budgetOpts.runId} with existing committed spend ($${existingRun.committed_usd.toFixed(4)}); open a fresh dedicated <=10% pilot ledger run.`);
    }
    const rawCountedBudget = strictFlagValue(opts.argv, '--counted-budget-usd');
    if (rawCountedBudget === undefined) {
      throw new Error('Refusing --pilot without --counted-budget-usd <n>: bind the pilot reservation ceiling to <=10% of the counted ledger cap before spending.');
    }
    const countedBudgetUsd = Number(rawCountedBudget);
    if (!Number.isFinite(countedBudgetUsd) || countedBudgetUsd <= 0) {
      throw new Error(`Invalid --counted-budget-usd value: ${JSON.stringify(rawCountedBudget)}`);
    }
    const maxPilotUsd = Math.min(PILOT_MAX_BUDGET_USD, countedBudgetUsd * PILOT_MAX_BUDGET_FRACTION);
    if (existingRun.budget_usd > maxPilotUsd + 1e-9) {
      throw new Error(`Refusing --pilot on ledger run ${budgetOpts.runId}: budget ($${existingRun.budget_usd.toFixed(2)}) exceeds pilot <=10% ceiling ($${maxPilotUsd.toFixed(2)}).`);
    }
    pilotRunBudgetMaxUsd = maxPilotUsd;
  }

  assertPathOutsideTrackedSourceTree(opts.outputDir, '--output');
  assertPathOutsideTrackedSourceTree(budgetOpts.ledgerPath, '--budget-ledger');
  assertDirectMeteredEndpoints(models);

  const preregistration = opts.attestFn
    ? opts.attestFn(preregPath)
    : attestPreregistration(preregPath, process.cwd(), new Date(), {
        entryId: INVENTORY_PROACTIVE_CATEGORY_COUNTED,
        observedJudges: [],
        stageUsesNoJudge: true,
        judgeCheckReason: 'deterministic zero-LLM inventory completeness, trace, and prefix-hash scorer',
      });

  const corpus = buildVerifiedCorpus(seed);
  if (corpus.corpus_sha256 !== PINNED_DEFAULT_CORPUS_SHA256) {
    throw new Error(`Corpus digest drift: expected ${PINNED_DEFAULT_CORPUS_SHA256}, got ${corpus.corpus_sha256}`);
  }
  const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);
  const product = productIdentityFor(gut);
  const attestedBuild = assertCountedBuildMatchesRegistry(product, INVENTORY_PROACTIVE_CATEGORY_COUNTED);
  const sourceTree = (opts.captureSourceTree ?? sourceTreeIdentity)();
  if (!sourceTree.git_head || !sourceTree.sha256) {
    throw new Error(`Refusing counted-confirmation without valid execution.source_tree git_head and sha256 (got git_head=${String(sourceTree.git_head)}, sha256=${String(sourceTree.sha256)}); run from a valid git checkout.`);
  }
  if (!pilot) {
    const attestedSha = /#([0-9a-f]{7,40})$/i.exec(attestedBuild.gbrain_pin)?.[1]?.toLowerCase();
    verifyPilotReceiptForCounted(opts.pilotReceiptPath ?? '', {
      models,
      gbrainVersion: attestedBuild.gbrain_version,
      corpusSha256: corpus.corpus_sha256,
      declaredSha: attestedSha,
      packageSha256: attestedBuild.gbrain_package_sha256,
      countedBudgetRunId: budgetOpts.runId,
      countedBudgetUsd: existingRun.budget_usd,
      paidWindowCapUsd: paidWindow?.cap_usd,
      sourceTreeGitHead: sourceTree.git_head,
      sourceTreeSha256: sourceTree.sha256,
    });
  }

  claimFreshOutputDir(opts.outputDir, { sourceTree });
  const rawSessionsPath = join(opts.outputDir, 'raw-sessions.jsonl');
  const turnsCheckpointPath = join(opts.outputDir, 'turns-checkpoint.jsonl');
  const receiptPath = join(opts.outputDir, 'receipt.json');

  await withHermeticEnv('invp-counted-pre', async () => {
    const h = await buildHarborBrain(corpus, gut.root);
    try {
      await runKeylessBaseline(corpus, gut.root, h);
      await checkListPagesSuppressionSafe(corpus, gut.root, h);
      await runPlantedBugSelftest(corpus, gut.root, h);
    } finally { await h.cleanup(); }
  });

  const startedAt = new Date().toISOString();
  const { run: budgetRun, guard } = startPaidRun(
    INVENTORY_PROACTIVE_CATEGORY_COUNTED,
    paidRunBudgetOptions(budgetOpts, paidWindow?.cap_usd, pilot ? Math.min(existingRun.budget_usd, pilotRunBudgetMaxUsd!) : existingRun.budget_usd),
  );
  const sessionsByModel: Record<string, Record<ArmId, SessionScoreSummary[]>> = {};
  const attemptsByModel: Record<string, ProviderAttemptSummary[]> = {};
  for (const m of models) {
    sessionsByModel[m] = { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] };
    attemptsByModel[m] = [];
  }
  const seenKeys = new Set<string>();
  let duplicateKeys = 0;
  let complete = false;
  let fatalError: unknown = null;
  const workerErrors: ProbeError[] = [];
  let budgetSummary: RunSummary | null = null;
  let handle: HarborBrainHandle | null = null;

  try {
    for (const model of models) {
      const b = bareModel(model);
      if (b.startsWith('particle-') || b.startsWith('gemini-')) {
        await probeCompatPreflight(model);
      } else {
        const keys = requiredPreflightKeysFor(model);
        const ledgerPreflightFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? rewritePreflightUrlForLedger(input) : input instanceof URL ? new URL(rewritePreflightUrlForLedger(input.toString())) : input;
          const nextInit = rewriteAnthropicPreflightBody(url, init, model);
          return globalThis.fetch(url, nextInit);
        }) as unknown as typeof fetch;
        const preflight = await runProviderKeyPreflight({
          requiredKeys: keys.probed, requiredNonProbedKeys: keys.presence, allowEmptyKeys: keys.probed.length === 0, fetchImpl: ledgerPreflightFetch,
        });
        if (!preflight.ok) throw new Error(`Live provider key preflight failed for ${model}`);
      }
    }

    handle = await buildHarborBrain(corpus, gut.root);
    const sharedHandle = handle;
    interface WorkItem { model: string; repeat: number; armId: ArmId; sessionId: string }
    const queue: WorkItem[] = [];
    for (let r = 1; r <= repeats; r++) {
      for (const armId of INVENTORY_ARMS) {
        for (const model of models) {
          const sessionId = `${bareModel(model)}--${armId}-r${r}`;
          if (seenKeys.has(sessionId)) duplicateKeys++;
          seenKeys.add(sessionId);
          queue.push({ model, repeat: r, armId, sessionId });
        }
      }
    }

    let nextIdx = 0;
    let stopScheduling = false;
    const seenWorkerErrorProbes = new Set<string>();
    const pushWorkerError = (err: ProbeError) => {
      if (seenWorkerErrorProbes.has(err.probe_id)) return;
      seenWorkerErrorProbes.add(err.probe_id);
      workerErrors.push({ ...err, message: scrubAttemptError(err.message) });
    };
    const workerCount = Math.min(concurrency, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!stopScheduling) {
        const idx = nextIdx++;
        if (idx >= queue.length) return;
        const item = queue[idx]!;
        let slotIndex: number | null = null;
        let recordedInfraTurn = false;
        const recordTurn = (turnRec: ScoredTurnRecord, partialSummary: SessionScoreSummary) => {
          if (INFRA_STOPS.has(turnRec.stop)) {
            recordedInfraTurn = true;
            stopScheduling = true;
          } else if (isMissingBillingUsage(turnRec)) {
            stopScheduling = true;
            pushWorkerError({
              probe_id: `${item.sessionId}/turn-${turnRec.turn_index}`,
              origin: 'dependency',
              message: 'missing_billing_usage (provider response omitted usage or billed zero USD)',
            });
          }
          const list = sessionsByModel[item.model]![item.armId];
          if (slotIndex === null) { slotIndex = list.length; list.push(partialSummary); }
          else list[slotIndex] = partialSummary;
          appendFileSync(turnsCheckpointPath, `${JSON.stringify({ recorded_at: new Date().toISOString(), session_id: item.sessionId, model: item.model, arm: item.armId, repeat: item.repeat, turn: turnRec })}\n`);
        };
        try {
          const result = await runInventorySession({
            handle: sharedHandle,
            corpus,
            armId: item.armId,
            model: item.model,
            repeat: item.repeat,
            sessionId: item.sessionId,
            rawOutputPath: rawSessionsPath,
            abortOnInfraStop: true,
            abortOnMissingUsage: true,
            throwOnArm1PrefixMutation: false,
            onTurnComplete: recordTurn,
            onTurnAbort: recordTurn,
            onProviderAttempt: (att) => { attemptsByModel[item.model]!.push(att); },
          });
          const list = sessionsByModel[item.model]![item.armId];
          if (slotIndex === null) list.push(result.summary);
          else list[slotIndex] = result.summary;
          const infraTurn = result.summary.turns.find(t => INFRA_STOPS.has(t.stop));
          if (infraTurn) {
            stopScheduling = true;
            pushWorkerError({
              probe_id: `${item.sessionId}/turn-${infraTurn.turn_index}`,
              origin: infraTurn.stop === 'harness_error' ? 'harness' : 'dependency',
              message: `stop=${infraTurn.stop}${infraTurn.error ? ` (${scrubAttemptError(infraTurn.error)})` : ''}`,
            });
          }
        } catch (err) {
          stopScheduling = true;
          if (!recordedInfraTurn) {
            pushWorkerError({
              probe_id: item.sessionId,
              origin: err instanceof InventoryHarnessError ? 'harness' : 'dependency',
              message: scrubAttemptError(err instanceof Error ? err.message : String(err)),
            });
          }
        }
      }
    });

    const settled = await Promise.allSettled(workers);
    for (const s of settled) {
      if (s.status === 'rejected') {
        stopScheduling = true;
        pushWorkerError({
          probe_id: 'counted-confirmation-worker',
          origin: 'harness',
          message: scrubAttemptError(s.reason instanceof Error ? s.reason.message : String(s.reason)),
        });
      }
    }
    if (workerErrors.length === 0 && !stopScheduling) complete = true;
    else {
      const firstErr = workerErrors[0]?.message ?? 'stopped after an aborted turn recorded in checkpoints';
      fatalError = new Error(`counted-confirmation stopped after session error(s): ${firstErr}`);
    }
  } catch (err) {
    fatalError = err;
  } finally {
    let cleanupError: unknown = null;
    try {
      if (handle) await handle.cleanup();
    } catch (err) {
      cleanupError = err;
    } finally {
      try {
        budgetSummary = budgetRun.close({ finish: complete && cleanupError === null && budgetRun.participant === null });
      } catch (err) {
        cleanupError ??= err;
      } finally {
        guard.uninstall();
      }
    }
    if (cleanupError) {
      workerErrors.push({
        probe_id: 'counted-confirmation-cleanup',
        origin: 'harness',
        message: scrubAttemptError(cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
      });
      fatalError ??= cleanupError;
    }
  }

  if (budgetSummary && budgetSummary.charged_reservations > 0) {
    fatalError ??= new Error(`counted-confirmation recorded ${budgetSummary.charged_reservations} unreconciled charged reservation(s) in ledger; refusing counted cost verdict`);
  }

  const built = buildCountedConfirmationReceipt({
    models, repeats, seed, corpusSha256: corpus.corpus_sha256, startedAt, pilot, concurrency,
    preregistration, product, sessionsByModel, attemptsByModel,
    sourceTree, duplicateKeys, budgetSummary,
    budgetRunId: budgetOpts.runId,
    budgetUsd: existingRun.budget_usd,
    paidWindow: paidWindow?.unit,
    rawSessionsFile: existsSync(rawSessionsPath) ? 'raw-sessions.jsonl' : undefined,
    workerErrors, fatalError,
  });
  if (existsSync(receiptPath)) throw new Error(`Refusing to overwrite existing receipt: ${receiptPath}`);
  writeReceipt(receiptPath, built.receipt);
  if (fatalError) throw sanitizeThrownError(fatalError);
  return {
    receiptPath,
    byModel: built.byModel,
    pooledArms: built.pooledArms,
    pooledVerdict: built.pooledVerdict,
    allModelsPassed: built.allModelsPassed,
  };
}

if (import.meta.main) {
  try {
  const argv = process.argv.slice(2);
  const mode = strictFlagValue(argv, '--mode') ?? 'ci';
  const rawSeed = strictFlagValue(argv, '--seed', { allowNegativeNumber: true });
  const seed = rawSeed !== undefined ? parseFiniteSeed(rawSeed) : DEFAULT_CORPUS_SEED;
  const rawOutput = strictFlagValue(argv, '--output');
  const gbrainSpec = gbrainSpecFrom(argv) ?? undefined;
  if (mode === 'ci' || mode === 'selftest') {
    const outputDir = resolve(rawOutput ?? join(process.cwd(), 'eval/reports/inventory-proactive-ci'));
    const res = await runKeylessCi({ outputDir, seed, gbrainSpec });
    console.log(JSON.stringify({
      mode, receipt: res.receiptPath, corpus_sha256: res.baseline.corpus_sha256,
      network_attempts: res.baseline.network_attempts + res.listPagesSafe.network_attempts + res.selftest.network_attempts,
      proactive_precision: res.baseline.proactive_precision, proactive_recall: res.baseline.proactive_recall,
      arm1_prefix_mutations: res.baseline.arm1_prefix_mutations, arm2_prefix_mutations: res.baseline.arm2_prefix_mutations,
      list_pages_suppression_safe: res.listPagesSafe.safe,
      selftest_passed: res.selftest.passed,
    }, null, 2));
  } else if (mode === 'stage0-smoke') {
    if (!rawOutput || !rawOutput.trim()) {
      throw new Error('stage0-smoke requires an explicit fresh --output <empty-dir>');
    }
    const rawRepeats = strictFlagValue(argv, '--repeats');
    const repeats = rawRepeats !== undefined ? parseBoundedRepeats(rawRepeats) : INVENTORY_PROACTIVE_DEFAULT_REPEATS;
    const model = strictFlagValue(argv, '--model') ?? INVENTORY_PROACTIVE_DEFAULT_SUBJECT;
    const res = await runStage0Smoke({ argv, outputDir: resolve(rawOutput), model, repeats, seed, gbrainSpec });
    console.log(JSON.stringify({ mode, receipt: res.receiptPath, verdict: res.verdict }, null, 2));
  } else if (mode === 'counted-confirmation') {
    if (!rawOutput || !rawOutput.trim()) {
      throw new Error('counted-confirmation requires an explicit fresh --output <empty-dir>');
    }
    const rawRepeats = strictFlagValue(argv, '--repeats');
    const rawConcurrency = strictFlagValue(argv, '--concurrency');
    const rawModels = strictFlagValue(argv, '--models');
    const preregPath = strictFlagValue(argv, '--prereg');
    const rawPilotReceipt = strictFlagValue(argv, '--pilot-receipt');
    const pilot = argv.includes('--pilot');
    const repeats = rawRepeats !== undefined ? parseBoundedRepeats(rawRepeats) : (pilot ? 1 : INVENTORY_PROACTIVE_COUNTED_REPEATS);
    const concurrency = rawConcurrency !== undefined ? parseBoundedConcurrency(rawConcurrency) : INVENTORY_PROACTIVE_DEFAULT_CONCURRENCY;
    const models = rawModels !== undefined ? parseFrontierModels(rawModels) : [...INVENTORY_PROACTIVE_FRONTIER_ROSTER];
    const res = await runCountedConfirmation({
      argv, outputDir: resolve(rawOutput), models, repeats, concurrency, pilot,
      pilotReceiptPath: rawPilotReceipt ? resolve(rawPilotReceipt) : undefined,
      seed, gbrainSpec, preregPath,
    });
    console.log(JSON.stringify({
      mode, receipt: res.receiptPath, all_models_passed: res.allModelsPassed, pooled_verdict: res.pooledVerdict,
    }, null, 2));
  } else if (mode === 'redact-counted') {
    const rawInput = strictFlagValue(argv, '--input');
    const runnerCommit = strictFlagValue(argv, '--runner-commit');
    const finalizedByCommit = strictFlagValue(argv, '--finalized-by-commit');
    if (!rawInput || !rawOutput || !runnerCommit) {
      throw new Error('redact-counted requires --input <private-receipt.json> --output <public-receipt.json> --runner-commit <sha>');
    }
    const res = writePublicCountedReceipt(resolve(rawInput), resolve(rawOutput), { runnerCommit, finalizedByCommit });
    console.log(JSON.stringify({ mode, output: res.outputPath, raw_receipt_sha256: res.rawReceiptSha256 }, null, 2));
  } else {
    throw new Error(`Unknown --mode "${mode}". Expected ci, selftest, stage0-smoke, counted-confirmation, or redact-counted.`);
  }
  } catch (err) {
    process.stderr.write(`${scrubAttemptError(err instanceof Error ? err.message : String(err))}\n`);
    process.exit(1);
  }
}

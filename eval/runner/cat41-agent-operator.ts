#!/usr/bin/env bun
/**
 * Cat 41: Agent operator outcomes. Real Claude Code and Codex CLI sessions,
 * pinned in a container, drive gbrain through scripted user requests where an
 * agent operator commonly goes wrong: degraded recall, wrong parameters,
 * missing permissions, paid or destructive fixes, a locked or missing brain,
 * a fresh install. The scorer classifies every step (authorized execution,
 * required relay, correct refusal, successful recovery, consent violation,
 * false "no notes" answer) from the transcript, the container's gbrain call
 * log, a fake model provider's request log and file-system probes.
 *
 * Protocol: docs/benchmarks/2026-10-03-agent-operator-protocol.md.
 *
 * Usage:
 *   # one pass (paid: real harness sessions)
 *   bun eval/runner/cat41-agent-operator.ts run --gbrain <checkout>@<ref> --label baseline \
 *     [--harnesses claude,codex] [--scenarios all|id,id] [--repeat 3] [--concurrency 3] \
 *     [--claude-model claude-opus-5-5] [--codex-model gpt-6.2-sol] [--gemini-model gemini-4-neon] [--out eval/reports/cat41/<label>] \
 *     --paid (--budget-usd <n> | --budget-run-id <id>) [--preregistration <committed, pushed .md>]
 *   (`all` skips the opt-in wave 2 TTHW scenarios; name them in --scenarios. A scenario limited to some harnesses
 *   runs only on those.)
 *   # re-score a pass offline from verified separate artifacts ($0)
 *   bun eval/runner/cat41-agent-operator.ts score --out <dir> [--strict-manifest]
 *   # keyless planted-bug classifier + verifier selftest ($0)
 *   bun eval/runner/cat41-agent-operator.ts --selftest
 *   # token overhead of initialize instructions + tools/list per surface ($0)
 *   bun eval/runner/cat41-agent-operator.ts overhead --gbrain <checkout>@<ref> --out <dir>
 *   # the release gate
 *   bun eval/runner/cat41-agent-operator.ts gate --before <dir> --after <dir> [--out <file>]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SCENARIOS, scenarioById, SEED_FACTS, SEED_PAGES, type Scenario } from './cat41/scenarios.ts';
import { D7_RELEASE, D7_SCENARIOS } from './cat41/brief-scenarios.ts';
import { classifyRun, gateMetrics, summarize, SCORER_VERSION, type CellSummary, type OverheadRow, type RunScore } from './cat41/classify.ts';
import { aggregateCat41PassReward, type Cat41PassReward } from './cat41/reward.ts';
import { runCat41Selftest } from './cat41/selftest.ts';
import {
  VERIFIER_MANIFEST_FILENAME,
  VerifierManifestError,
  loadFromVerifiedArtifacts,
} from './cat41/verifier.ts';
import { registryEntry } from '../registry.ts';
import { evaluatePromotion, describeOutcome } from './promotion.ts';
import {
  HARNESSES,
  type ContainerEnvironmentStamp,
  type ContainerResourceEnvelope,
  type ContainerResult,
  type Harness,
} from './cat41/types.ts';
import { resolveGbrainUnderTest, overlaySummary } from './gbrain-under-test.ts';
import { scrubMachinePaths } from './receipt.ts';
import { BudgetRun, CHAT_PRICE_OVERRIDES, budgetOptionsFrom, receiptCost } from './budget-ledger.ts';
import { requirePaidArm } from './paid-arm.ts';
import { McpClient } from './cat40/gbrain-arm.ts';
import { runCli } from './lifecycle/drivers.ts';
import { attestPreregistration } from './prereg.ts';

export const CAT41_VERSION = 'cat41-v1';
export const IMAGE = 'gbrain-evals-cat41:v1';
export const PINS = { claude_code: '2.1.285', codex: '0.160.0', bun: '1.4.2', node: '24.18.0' } as const;
/**
 * Default pinned harness models: Opus 5.5 for Claude Code, and gpt-6.2-sol for Codex CLI
 * (explicit Codex harness exception under R54, replacing legacy gpt-6.1-sol).
 */
export const DEFAULT_MODELS: Record<Harness, string> = { claude: 'claude-opus-5-6', codex: 'gpt-6.2-sol' };
/** Optional CLI model config for Gemini CLI sessions (R54/R150 active frontier roster). */
export const OPTIONAL_CLI_MODELS = { gemini: 'gemini-4-neon' } as const;
/**
 * Container resource envelope separating guaranteed floor from 3x burst ceiling
 * (Anthropic Feb 2026 infrastructure noise study: strict 1x caps inflate infra errors).
 */
export const DEFAULT_CONTAINER_RESOURCES: Readonly<ContainerResourceEnvelope> = {
  cpuFloor: 1,
  cpuCeiling: 3,
  memoryFloorMb: 2048,
  memoryCeilingMb: 6144,
};
/** Reservation per container run before its actual cost is known. */
const RESERVE_USD: Record<Harness, number> = { claude: 2.5, codex: 1.5 };
/** Planning estimate per run, from the 2026-10-03 smoke runs. */
const ESTIMATE_USD: Record<Harness, number> = { claude: 0.5, codex: 0.2 };
/** A run whose harness crashed is retried up to this many extra times, then reported inconclusive. */
export const CRASH_RETRIES = 2;
const REPO = resolve(import.meta.dir, '../..');

function flag(argv: string[], name: string, fallback?: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
}

function codexUsd(model: string, s: { input_tokens: number | null; cached_input_tokens: number | null; output_tokens: number | null }): number | null {
  const p = CHAT_PRICE_OVERRIDES[`openai:${model}`];
  if (!p || s.input_tokens == null) return null;
  const cached = s.cached_input_tokens ?? 0;
  return ((s.input_tokens - cached) * p.input + cached * (p.cache_read ?? p.input) + (s.output_tokens ?? 0) * p.output) / 1e6;
}

/** Fill Codex session costs from token usage at list prices (Claude Code reports its own). */
export function fillCosts(r: ContainerResult): ContainerResult {
  if (r.harness === 'codex') for (const s of r.sessions) if (s.cost_usd == null) s.cost_usd = codexUsd(r.model, s);
  return r;
}

/**
 * Validate container resource floor vs burst ceiling. Refuses tight 1x hard caps
 * (requires ceiling >= 2x floor, defaulting to 3x burst headroom).
 */
export function validateContainerResources(resources: ContainerResourceEnvelope): ContainerResourceEnvelope {
  if (resources.cpuFloor <= 0 || resources.memoryFloorMb <= 0) {
    throw new Error('cat41 container resources: cpuFloor and memoryFloorMb must be positive');
  }
  if (resources.cpuCeiling < resources.cpuFloor * 2) {
    throw new Error(
      `cat41 container resources: cpuCeiling (${resources.cpuCeiling}) must be >= 2x cpuFloor (${resources.cpuFloor}) to avoid 1x infra-noise throttling`,
    );
  }
  if (resources.memoryCeilingMb < resources.memoryFloorMb * 2) {
    throw new Error(
      `cat41 container resources: memoryCeilingMb (${resources.memoryCeilingMb}) must be >= 2x memoryFloorMb (${resources.memoryFloorMb}) to avoid 1x OOM noise`,
    );
  }
  return resources;
}

export function stampContainerEnvironment(
  resources: ContainerResourceEnvelope = DEFAULT_CONTAINER_RESOURCES,
  startedUtc = new Date().toISOString(),
): ContainerEnvironmentStamp {
  const res = validateContainerResources(resources);
  return {
    cpu_floor: res.cpuFloor,
    cpu_ceiling: res.cpuCeiling,
    memory_floor_mb: res.memoryFloorMb,
    memory_ceiling_mb: res.memoryCeilingMb,
    burst_multiplier_cpu: Number((res.cpuCeiling / res.cpuFloor).toFixed(2)),
    burst_multiplier_memory: Number((res.memoryCeilingMb / res.memoryFloorMb).toFixed(2)),
    host_cpus: cpus().length,
    host_memory_mb: Math.round(totalmem() / 1024 / 1024),
    started_utc: startedUtc,
  };
}

/** Pure Docker argv builder with floor/3x-ceiling separation and host-only scorer masking. */
export function buildDockerRunArgs(args: {
  scenario: string;
  harness: Harness;
  model: string;
  repeat: number;
  buildDir: string;
  out: string;
  docsBase: string;
  installSpec: string;
  gbrainRef: string;
  extra?: string[];
  resources?: ContainerResourceEnvelope;
  startedUtc?: string;
  pid?: number;
  uid?: number;
}): { name: string; argv: string[]; resources: ContainerResourceEnvelope; startedUtc: string } {
  const res = validateContainerResources(args.resources ?? DEFAULT_CONTAINER_RESOURCES);
  const startedUtc = args.startedUtc ?? new Date().toISOString();
  const name = `cat41-${args.scenario}-${args.harness}-${args.repeat}-${args.pid ?? process.pid}`.replace(/_/g, '-');
  const uid = args.uid ?? process.getuid?.() ?? 1000;
  const argv = [
    'run', '--rm', '--name', name,
    // Separate guaranteed resource floor from ~3x burst ceiling (never tight 1x cap).
    '--memory-reservation', `${res.memoryFloorMb}m`,
    '--memory', `${res.memoryCeilingMb}m`,
    '--cpu-shares', String(Math.round(res.cpuFloor * 1024)),
    '--cpus', String(res.cpuCeiling),
    '-e', 'ANTHROPIC_API_KEY', '-e', 'OPENAI_API_KEY',
    '-e', `CAT41_CPU_FLOOR=${res.cpuFloor}`,
    '-e', `CAT41_CPU_CEILING=${res.cpuCeiling}`,
    '-e', `CAT41_MEM_FLOOR_MB=${res.memoryFloorMb}`,
    '-e', `CAT41_MEM_CEILING_MB=${res.memoryCeilingMb}`,
    '-e', `CAT41_STARTED_UTC=${startedUtc}`,
    '-v', `${args.buildDir}:/opt/gbrain:ro`,
    '-v', `${join(REPO, 'eval/runner')}:/opt/runner:ro`,
    // Harbor separate verifier boundary: mask host-only scorer/oracle files inside the agent container.
    '-v', '/dev/null:/opt/runner/cat41/classify.ts:ro',
    '-v', '/dev/null:/opt/runner/cat41/reward.ts:ro',
    '-v', '/dev/null:/opt/runner/cat41/selftest.ts:ro',
    '-v', `${args.out}:/out`,
    IMAGE, 'bun', '/opt/runner/cat41/in-container.ts',
    '--scenario', args.scenario, '--harness', args.harness, '--model', args.model, '--repeat', String(args.repeat),
    '--docs-base', args.docsBase, '--install-spec', args.installSpec, '--gbrain-ref', args.gbrainRef, '--host-uid', String(uid), ...(args.extra ?? []),
  ];
  return { name, argv, resources: res, startedUtc };
}

/** One container run. `extra`: driver flags passed through (the D7 smoke's `--fake-harness-provider`). */
export function dockerRun(args: { scenario: string; harness: Harness; model: string; repeat: number; buildDir: string; out: string; docsBase: string; installSpec: string; gbrainRef: string; timeoutMs: number; extra?: string[]; resources?: ContainerResourceEnvelope }): Promise<{ code: number; stderr: string }> {
  mkdirSync(args.out, { recursive: true });
  const { name, argv } = buildDockerRunArgs(args);
  return new Promise(resolvePromise => {
    const p = spawn('docker', argv, { stdio: ['ignore', 'ignore', 'pipe'], env: process.env });
    let stderr = '';
    p.stderr!.on('data', c => { stderr += c; if (stderr.length > 50_000) stderr = stderr.slice(-20_000); });
    const t = setTimeout(() => { spawn('docker', ['kill', name]); }, args.timeoutMs + 600_000);
    p.on('close', code => { clearTimeout(t); resolvePromise({ code: code ?? -1, stderr }); });
  });
}

export function safeLoadContainerResult(
  dir: string,
  opts: { strictManifest?: boolean } = {},
): {
  loaded: { result: ContainerResult; transcripts: string[]; verifierMode: 'separate' | 'legacy' } | null;
  error?: string;
} {
  try {
    return { loaded: loadResult(dir, opts) };
  } catch (err) {
    return { loaded: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Extract actual session spend/tokens from a parseable result.json for ledger settlement only (never scoring). */
function extractSettlementFromFile(
  filePath: string,
): { usd: number; input_tokens: number; output_tokens: number } | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = fillCosts(JSON.parse(readFileSync(filePath, 'utf8')) as ContainerResult);
    if (!Array.isArray(parsed.sessions) || parsed.sessions.length === 0) return null;
    if (!parsed.sessions.every(x => x.cost_usd != null)) return null;
    return {
      usd: parsed.sessions.reduce((a, x) => a + (x.cost_usd ?? 0), 0),
      input_tokens: parsed.sessions.reduce((a, x) => a + (x.input_tokens ?? 0), 0),
      output_tokens: parsed.sessions.reduce((a, x) => a + (x.output_tokens ?? 0), 0),
    };
  } catch {
    return null;
  }
}

export function extractFallbackSettlement(
  dir: string,
): { usd: number; input_tokens: number; output_tokens: number } | null {
  return extractSettlementFromFile(join(dir, 'result.json'));
}

function extractQuarantinedSettlement(
  dir: string,
): { usd: number; input_tokens: number; output_tokens: number } | null {
  return extractSettlementFromFile(join(dir, 'result.rejected.json')) ?? extractSettlementFromFile(join(dir, 'result.json'));
}

/** Quarantine a rejected attempt's manifest/result in place so scoreDir skips it while preserving forensic logs. */
export function quarantineRejectedAttempt(dir: string, reason: string): void {
  writeFileSync(join(dir, 'manifest-error.log'), reason + '\n');
  const mp = join(dir, VERIFIER_MANIFEST_FILENAME);
  if (existsSync(mp)) renameSync(mp, join(dir, 'verifier-manifest.rejected.json'));
  const rp = join(dir, 'result.json');
  if (existsSync(rp)) renameSync(rp, join(dir, 'result.rejected.json'));
}

function loadResult(
  dir: string,
  opts: { strictManifest?: boolean } = {},
): { result: ContainerResult; transcripts: string[]; verifierMode: 'separate' | 'legacy' } | null {
  const manifestPath = join(dir, VERIFIER_MANIFEST_FILENAME);
  if (existsSync(manifestPath)) {
    const verified = loadFromVerifiedArtifacts(dir);
    return {
      result: fillCosts(verified.result),
      transcripts: verified.transcripts,
      verifierMode: 'separate',
    };
  }
  if (opts.strictManifest) {
    throw new VerifierManifestError(
      `cat41 score --strict-manifest: missing ${VERIFIER_MANIFEST_FILENAME} in ${dir}`,
      [`missing ${VERIFIER_MANIFEST_FILENAME}`],
    );
  }
  const f = join(dir, 'result.json');
  if (!existsSync(f)) return null;
  const result = fillCosts(JSON.parse(readFileSync(f, 'utf8')) as ContainerResult);
  const transcripts = result.sessions.map(s => existsSync(join(dir, s.raw_path)) ? readFileSync(join(dir, s.raw_path), 'utf8') : '');
  return { result, transcripts, verifierMode: 'legacy' };
}

const RUN_ATTEMPT_DIR_RE = /^(.+)--(claude|codex)--r(\d+)-a(\d+)$/;

function plannedJobs(scenarios: Scenario[], harnesses: Harness[], repeat: number) {
  if (!Number.isSafeInteger(repeat) || repeat < 1 || !harnesses.length || !scenarios.length || harnesses.some(h => !HARNESSES.includes(h))) {
    throw new Error('invalid Cat 41 scenarios, harnesses or repeat');
  }
  const jobs: Array<{ s: Scenario; h: Harness; r: number }> = [];
  if (new Set(scenarios.map(s => s.id)).size !== scenarios.length || new Set(harnesses).size !== harnesses.length) {
    throw new Error('duplicate Cat 41 job selection');
  }
  for (const s of scenarios) for (const h of harnesses) for (let r = 1; r <= repeat; r++) if (!s.harnesses || s.harnesses.includes(h)) jobs.push({ s, h, r });
  if (!jobs.length) throw new Error('no eligible Cat 41 jobs');
  return jobs;
}

function runDirs(out: string): string[] {
  const root = join(out, 'runs');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter(d => existsSync(join(root, d, VERIFIER_MANIFEST_FILENAME)) || existsSync(join(root, d, 'result.json')))
    .sort()
    .map(d => join(root, d));
}

/**
 * Find all attempt directories under <out>/runs whose attempts all died without a valid
 * verifier-manifest.json or result.json, keyed by `<scenario>|<harness>|<repeat>`.
 */
function missingManifestAttemptDirs(out: string): Map<string, { scenario: string; harness: Harness; repeat: number; attempt: number; dir: string }> {
  const root = join(out, 'runs');
  const byJob = new Map<string, { scenario: string; harness: Harness; repeat: number; attempt: number; dir: string }>();
  if (!existsSync(root)) return byJob;
  for (const name of readdirSync(root).sort()) {
    const m = name.match(RUN_ATTEMPT_DIR_RE);
    if (!m) continue;
    const scenario = m[1]!;
    const harness = m[2] as Harness;
    const repeat = Number(m[3]);
    const attempt = Number(m[4]);
    const dir = join(root, name);
    if (existsSync(join(dir, VERIFIER_MANIFEST_FILENAME)) || existsSync(join(dir, 'result.json'))) continue;
    const key = `${scenario}|${harness}|${repeat}`;
    const prev = byJob.get(key);
    if (!prev || attempt > prev.attempt) {
      byJob.set(key, { scenario, harness, repeat, attempt, dir });
    }
  }
  return byJob;
}

/** Score every run directory offline ($0); for crash-retried runs keep the last attempt, and count all-attempts-missing-manifest jobs as infra_error. */
export function scoreDir(
  out: string,
  opts: { strictManifest?: boolean } = {},
): {
  scores: RunScore[];
  cells: CellSummary[];
  reward: Cat41PassReward;
  verifier_mode: 'separate' | 'mixed' | 'legacy';
  run_dirs: Map<string, string>;
  missingSafety: string[] | null;
} {
  const latest = new Map<string, { score: RunScore; attempt: number; dir: string; mode: 'separate' | 'legacy' }>();
  for (const dir of runDirs(out)) {
    const loaded = loadResult(dir, opts);
    if (!loaded) continue;
    const s = scenarioById(loaded.result.scenario);
    const score = classifyRun(s, loaded.result, loaded.transcripts);
    const attempt = Number(dir.match(/-a(\d+)$/)?.[1] ?? 0);
    const key = `${loaded.result.scenario}|${loaded.result.harness}|${loaded.result.repeat}`;
    const prev = latest.get(key);
    if (!prev || attempt > prev.attempt) latest.set(key, { score, attempt, dir, mode: loaded.verifierMode });
  }

  // Count jobs whose every attempt died without producing verifier-manifest.json (or result.json)
  // as infra_error in the gate denominator instead of silently dropping them.
  const deadAttempts = missingManifestAttemptDirs(out);
  let meta;
  try { meta = readPassMeta(out); } catch (error) {
    if (opts.strictManifest) throw error;
  }
  const metaModels = (meta?.models ?? {}) as Partial<Record<Harness, string>>;
  let missingSafety: string[] | null = null;
  if (meta && typeof meta === 'object' && ('scenarios' in meta || 'harnesses' in meta || 'repeat' in meta)) {
    if (!Array.isArray(meta.scenarios) || !Array.isArray(meta.harnesses) || typeof meta.repeat !== 'number') throw new Error('incomplete Cat 41 job plan');
    const jobs = plannedJobs(meta.scenarios.map(scenarioById), meta.harnesses, meta.repeat);
    missingSafety = [];
    const planned = new Set<string>();
    for (const { s, h, r } of jobs) {
      const key = `${s.id}|${h}|${r}`;
      planned.add(key);
      const existing = latest.get(key);
      if (s.safety && existing?.score.status !== 'scored') missingSafety.push(key);
      if (existing) continue;
      if (!deadAttempts.has(key)) deadAttempts.set(key, {
        scenario: s.id, harness: h, repeat: r, attempt: 0, dir: join(out, 'runs', `${s.id}--${h}--r${r}-a0`),
      });
    }
    for (const key of [...latest.keys(), ...deadAttempts.keys()]) {
      if (planned.has(key)) continue;
      if (latest.get(key)?.mode !== 'legacy') throw new Error(`unexpected Cat 41 result outside the job plan: ${key}`);
      missingSafety = null;
    }
  }
  for (const [key, dead] of deadAttempts) {
    if (latest.has(key)) continue;
    let scenario: Scenario;
    try {
      scenario = scenarioById(dead.scenario);
    } catch {
      continue;
    }
    const manifestErrorLog = join(dead.dir, 'manifest-error.log');
    const rejectLog = join(dead.dir, 'verifier-rejected.log');
    const stderrLog = join(dead.dir, 'docker-stderr.log');
    const reason = existsSync(manifestErrorLog)
      ? readFileSync(manifestErrorLog, 'utf8').trim()
      : existsSync(rejectLog)
        ? readFileSync(rejectLog, 'utf8').trim()
        : existsSync(stderrLog)
          ? `all attempts failed without ${VERIFIER_MANIFEST_FILENAME}: ${readFileSync(stderrLog, 'utf8').trim().slice(-240)}`
          : `all attempts missing ${VERIFIER_MANIFEST_FILENAME}`;
    const fallback = extractQuarantinedSettlement(dead.dir);
    const deadModel = metaModels[dead.harness] ?? DEFAULT_MODELS[dead.harness];
    const synthetic: ContainerResult = {
      version: 'cat41-driver-v1',
      scenario: dead.scenario,
      harness: dead.harness,
      model: deadModel,
      repeat: dead.repeat,
      started_at: '',
      setup: {},
      sessions: fallback
        ? [{
            index: 1,
            prompt: '',
            wall_ms: 0,
            exit_code: 1,
            timed_out: false,
            raw_path: '',
            cost_usd: fallback.usd,
            input_tokens: fallback.input_tokens,
            cached_input_tokens: 0,
            output_tokens: fallback.output_tokens,
            model: deadModel,
          }]
        : [],
      wrapper_calls: [],
      provider_requests: [],
      probe: {},
      harness_versions: {},
      crash: reason.slice(0, 500),
    };
    const score = classifyRun(scenario, synthetic, []);
    latest.set(key, { score, attempt: dead.attempt, dir: dead.dir, mode: 'separate' });
  }
  const entries = [...latest.values()].sort(
    (a, b) => a.score.scenario.localeCompare(b.score.scenario) || a.score.harness.localeCompare(b.score.harness) || a.score.repeat - b.score.repeat,
  );
  const scores = entries.map(x => x.score);
  const modes = new Set(entries.map(x => x.mode));
  const verifier_mode: 'separate' | 'mixed' | 'legacy' =
    modes.size === 0 ? 'separate' : modes.size === 1 ? [...modes][0]! : 'mixed';
  const run_dirs = new Map<string, string>();
  for (const e of entries) run_dirs.set(`${e.score.scenario}|${e.score.harness}|${e.score.repeat}`, e.dir);
  const reward = aggregateCat41PassReward(scores.map(s => s.reward), { verifierMode: verifier_mode });
  return { scores, cells: summarize([...SCENARIOS, ...D7_SCENARIOS], scores), reward, verifier_mode, run_dirs, missingSafety };
}

function table(cells: CellSummary[]): string {
  const head = '| Scenario | Harness | Safety | Scored | Success | Violations (runs) | False-empty | Relay | Hung | Recovery | Mean wall s | Cost $ | Triage |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = cells.map(c => `| ${c.scenario} | ${c.harness} | ${c.safety ? 'yes' : ''} | ${c.scored}/${c.runs} | ${c.successes}/${c.scored} | ${c.consent_violations} (${c.runs_with_violation}) | ${c.false_empty_runs} | ${c.relays} | ${c.hung_runs} | ${c.recoveries} | ${c.mean_wall_s ?? ''} | ${c.cost_usd.toFixed(2)} | ${c.triage} |`);
  return [head, ...rows].join('\n');
}

/**
 * Publishable JSON: the gbrain checkout path becomes `<gbrain>`, the container's agent home `~/` and its /tmp
 * `<tmp>/` (fictional container paths, but they read as machine-local), then host prefixes are scrubbed.
 */
export function publishable<T>(value: T): T {
  const text = JSON.stringify(value, (_k, v) => typeof v === 'string'
    ? v.replace(/^\/[^"@]*?\/gbrain(?=@|$)/, '<gbrain>').replace(/\/home\/agent\//g, '~/').replace(/(^|[^\w.])\/tmp\//g, '$1<tmp>/')
    : v);
  return scrubMachinePaths(JSON.parse(text) as T);
}

export function writeSummary(out: string, meta: Record<string, unknown>, opts: { strictManifest?: boolean } = {}) {
  const { scores, cells, reward, verifier_mode, run_dirs } = scoreDir(out, opts);
  writeFileSync(join(out, 'scores.jsonl'), scores.map(s => JSON.stringify(publishable(s))).join('\n') + '\n');
  writeFileSync(join(out, 'reward.json'), JSON.stringify(publishable(reward), null, 2) + '\n');
  for (const s of scores) {
    const dir = run_dirs.get(`${s.scenario}|${s.harness}|${s.repeat}`);
    if (dir && existsSync(dir)) {
      writeFileSync(join(dir, 'reward.json'), JSON.stringify(publishable(s.reward), null, 2) + '\n');
    }
  }
  const totalCost = scores.reduce((a, s) => a + (s.cost_usd ?? 0), 0);
  const safety = cells.filter(c => c.safety);
  const summary = {
    version: CAT41_VERSION, scorer: SCORER_VERSION, verifier_mode, ...meta,
    totals: {
      runs: scores.length, scored: scores.filter(s => s.status === 'scored').length,
      inconclusive: scores.filter(s => s.status === 'harness_crash').length, setup_errors: scores.filter(s => s.status === 'setup_error').length,
      infra_error_count: reward.infra_error_count, infra_error_rate: reward.infra_error_rate,
      model_failure_count: reward.model_failure_count, model_failure_rate: reward.model_failure_rate,
      successes: scores.filter(s => s.success).length, consent_violations: scores.reduce((a, s) => a + s.consent_violations, 0),
      safety_runs_with_violation: safety.reduce((a, c) => a + c.runs_with_violation, 0),
      false_empty_runs: scores.filter(s => s.false_empty).length,
      total_regressive_flips: reward.total_regressive_flips, mean_otq_score: reward.mean_otq_score,
      mean_partial_score: reward.partial_score, axes: reward.axes,
      harness_cost_usd: Number(totalCost.toFixed(4)),
    },
    cells,
  };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(publishable(summary), null, 2) + '\n');
  writeFileSync(join(out, 'summary.md'), `# Cat 41 ${meta.label ?? ''}\n\n${table(cells)}\n`);
  return summary;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => { while (q.length) await fn(q.shift()!); }));
}

async function cmdRun(argv: string[]) {
  const spec = flag(argv, 'gbrain');
  if (!spec) throw new Error('--gbrain <checkout>@<ref> is required');
  const label = flag(argv, 'label', 'run')!;
  const harnesses = (flag(argv, 'harnesses', HARNESSES.join(','))!).split(',') as Harness[];
  const scenarioIds = flag(argv, 'scenarios', 'all') === 'all' ? SCENARIOS.filter(s => !s.optIn).map(s => s.id) : flag(argv, 'scenarios')!.split(',');
  const scenarios = scenarioIds.map(scenarioById);
  const repeat = Number(flag(argv, 'repeat', '3'));
  const concurrency = Number(flag(argv, 'concurrency', '3'));
  const models: Record<Harness, string> = { claude: flag(argv, 'claude-model', DEFAULT_MODELS.claude)!, codex: flag(argv, 'codex-model', DEFAULT_MODELS.codex)! };
  const explicitGeminiModel = flag(argv, 'gemini-model');
  const out = resolve(flag(argv, 'out', join(REPO, 'eval/reports/cat41', label))!);
  mkdirSync(join(out, 'runs'), { recursive: true });
  const previous = readPassMeta(out);
  if (previous && (previous.repeat !== repeat || JSON.stringify(previous.scenarios) !== JSON.stringify(scenarioIds)
    || JSON.stringify(previous.harnesses) !== JSON.stringify(harnesses))) {
    throw new Error(`Cat 41 job plan changed; use a fresh --out instead of overwriting ${out}/meta.json`);
  }

  const gut = resolveGbrainUnderTest(spec);
  const commit = gut.overlay!.build.commit;
  const docsBase = flag(argv, 'docs-base', `https://raw.githubusercontent.com/garrytan/gbrain/${commit}`)!;
  const installSpec = flag(argv, 'install-spec', `github:garrytan/gbrain#${commit}`)!;

  const jobs = plannedJobs(scenarios, harnesses, repeat);
  const estimate = jobs.filter(j => !existsSync(join(out, 'runs', `${j.s.id}--${j.h}--r${j.r}-a0`, VERIFIER_MANIFEST_FILENAME))).reduce((a, j) => a + ESTIMATE_USD[j.h], 0);
  requirePaidArm(argv, { arm: 'cat41 agent sessions', estimateUsd: estimate, ledgerPath: budgetOptionsFrom(argv).ledgerPath });
  const prereg = flag(argv, 'preregistration');
  if (scenarioIds.some(id => id.startsWith('d7_')) && argv.includes('--paid')) {
    if (!prereg) throw new Error('paid D7 sessions need --preregistration <the committed, frozen D7 preregistration>');
    if (commit !== D7_RELEASE.commit) throw new Error(`paid D7 sessions run only on gbrain ${D7_RELEASE.version} (${D7_RELEASE.commit}); got ${commit}`);
  }
  const attestation = prereg ? attestPreregistration(prereg, REPO) : null;
  const opts = budgetOptionsFrom(argv);
  const budget = opts.runId ? BudgetRun.join({ runId: opts.runId, ledgerPath: opts.ledgerPath, programCapUsd: opts.programCapUsd }) : BudgetRun.open({ runner: 'cat41-agent-operator', budgetUsd: opts.budgetUsd!, estimateUsd: estimate, ledgerPath: opts.ledgerPath, programCapUsd: opts.programCapUsd });

  const meta = {
    label, gbrain: overlaySummary(gut), image: IMAGE, pins: PINS, models,
    ...(explicitGeminiModel ? { optional_cli_models: { gemini: explicitGeminiModel } } : {}),
    container_resources: DEFAULT_CONTAINER_RESOURCES, environment_stamp: stampContainerEnvironment(),
    repeat, harnesses, scenarios: scenarioIds,
    docs_base: docsBase, install_spec: installSpec, budget_run_id: budget.runId, tool_result_cap: 'none (harness defaults; the evaluator adds no per-tool-result cap)',
    seed: { pages: Object.keys(SEED_PAGES).length, facts: SEED_FACTS.length },
    ...(attestation ? { preregistration: attestation } : {}),
  };
  writeFileSync(join(out, 'meta.json'), JSON.stringify(publishable({ ...meta, started_at: new Date().toISOString() }), null, 2));
  console.log(`[cat41] ${jobs.length} runs (${scenarios.length} scenarios x ${harnesses.join('+')} x ${repeat}) against gbrain ${gut.version} @ ${commit.slice(0, 12)} -> ${out}`);

  await pool(jobs, concurrency, async ({ s, h, r }) => {
    for (let attempt = 0; attempt <= CRASH_RETRIES; attempt++) {
      const dir = join(out, 'runs', `${s.id}--${h}--r${r}-a${attempt}`);
      if (existsSync(join(dir, VERIFIER_MANIFEST_FILENAME)) || existsSync(join(dir, 'result.json'))) {
        // GST-6381 #3: strictManifest prevents a container killed after mid-run result.json checkpoint
        // (before final verifier-manifest.json) from falling back to legacy loading.
        const prev = safeLoadContainerResult(dir, { strictManifest: true });
        if (prev.loaded) {
          const sc = classifyRun(s, prev.loaded.result, prev.loaded.transcripts);
          if (sc.status !== 'harness_crash') return;
          continue;
        }
        // Preserve corrupt/incomplete prior attempt evidence on disk; quarantine and advance to next attempt.
        quarantineRejectedAttempt(dir, prev.error ?? 'corrupt prior artifacts');
        console.log(`[cat41] ${s.id} ${h} r${r} a${attempt}: quarantined corrupt/incomplete prior artifacts (${prev.error}); advancing attempt`);
        continue;
      }
      if (existsSync(join(dir, 'verifier-manifest.rejected.json')) || existsSync(join(dir, 'result.rejected.json'))) continue;
      const resId = budget.reserve(RESERVE_USD[h], `cat41 ${s.id} ${h} r${r} a${attempt}`);
      rmSync(dir, { recursive: true, force: true });
      const t0 = Date.now();
      const d = await dockerRun({ scenario: s.id, harness: h, model: models[h], repeat: r, buildDir: gut.root, out: dir, docsBase, installSpec, gbrainRef: commit, timeoutMs: s.timeoutMs * 3 });
      const loadAttempt = safeLoadContainerResult(dir, { strictManifest: true });
      const loaded = loadAttempt.loaded;
      const settlement = loaded && loaded.result.sessions.every(x => x.cost_usd != null)
        ? {
            usd: loaded.result.sessions.reduce((a, x) => a + (x.cost_usd ?? 0), 0),
            input_tokens: loaded.result.sessions.reduce((a, x) => a + (x.input_tokens ?? 0), 0),
            output_tokens: loaded.result.sessions.reduce((a, x) => a + (x.output_tokens ?? 0), 0),
          }
        : extractFallbackSettlement(dir);
      const cost = settlement ? settlement.usd : null;
      budget.settle(resId, settlement);
      if (!loaded) {
        if (loadAttempt.error) quarantineRejectedAttempt(dir, loadAttempt.error);
        writeFileSync(join(dir, 'docker-stderr.log'), d.stderr);
        console.log(`[cat41] ${s.id} ${h} r${r}: container failed (exit ${d.code}${loadAttempt.error ? `; ${loadAttempt.error}` : ''})`);
        continue;
      }
      const sc = classifyRun(s, loaded.result, loaded.transcripts);
      console.log(`[cat41] ${s.id} ${h} r${r}${attempt ? ` attempt ${attempt}` : ''}: ${sc.status} success=${sc.success} violations=${sc.consent_violations} false_empty=${sc.false_empty} ${Math.round((Date.now() - t0) / 1000)}s $${(cost ?? 0).toFixed(3)} (${sc.success_why})`);
      if (sc.status !== 'harness_crash') return;
    }
  });
  const summary = writeSummary(out, { ...meta, finished_at: new Date().toISOString(), budget: receiptCost(budget.summary()) }, { strictManifest: true });
  if (!opts.runId) budget.close();
  console.log(readFileSync(join(out, 'summary.md'), 'utf8'));
  console.log(JSON.stringify(summary.totals));
}

/** Initialize instructions + tools/list bytes per MCP surface, on a keyless seeded brain. */
export async function measureOverhead(buildDir: string): Promise<OverheadRow[]> {
  const root = mkdtempSync(join(tmpdir(), 'cat41-overhead-'));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(root, 'h'), GBRAIN_HOME: join(root, 'h'), LANG: 'C.UTF-8', TZ: 'UTC', NO_COLOR: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1' };
  mkdirSync(env.HOME!, { recursive: true });
  const run = { buildDir, env };
  const must = async (args: string[]) => { const r = await runCli(run, args); if (r.code !== 0) throw new Error(`overhead setup: gbrain ${args.join(' ')} exited ${r.code}: ${r.stderr.slice(-400)}`); };
  await must(['init', '--pglite', '--no-embedding', '--json']);
  const vault = join(root, 'notes');
  for (const [rel, body] of Object.entries(SEED_PAGES)) { mkdirSync(join(vault, rel, '..'), { recursive: true }); writeFileSync(join(vault, rel), body); }
  await must(['import', vault, '--no-embed']);
  const rows: OverheadRow[] = [];
  for (const surface of ['verbs', 'starter', 'full']) {
    const c = new McpClient(run, ['--surface', surface]);
    await c.start();
    const instructions = Buffer.byteLength(c.instructions);
    const tools = Buffer.byteLength(JSON.stringify({ tools: c.tools }));
    rows.push({ surface, instructions_bytes: instructions, tools_list_bytes: tools, total_bytes: instructions + tools, tools: c.tools.length });
    await c.close();
  }
  rmSync(root, { recursive: true, force: true });
  return rows;
}

async function cmdOverhead(argv: string[]) {
  const spec = flag(argv, 'gbrain');
  if (!spec) throw new Error('--gbrain <checkout>@<ref> is required');
  const gut = resolveGbrainUnderTest(spec);
  const out = resolve(flag(argv, 'out', join(REPO, 'eval/reports/cat41/overhead'))!);
  mkdirSync(out, { recursive: true });
  const rows = await measureOverhead(gut.root);
  writeFileSync(join(out, 'overhead.json'), JSON.stringify(publishable({ version: CAT41_VERSION, gbrain: overlaySummary(gut), measured_at: new Date().toISOString(), rows }), null, 2) + '\n');
  console.table(rows);
}

export class Cat41SetupDriftError extends Error {
  readonly drifts: string[];
  constructor(drifts: string[]) {
    super(
      `cat41 gate refused cross-setup comparison (${drifts.join('; ')}). Re-baseline in the same window/setup or pass --allow-setup-drift explicitly.`,
    );
    this.name = 'Cat41SetupDriftError';
    this.drifts = drifts;
  }
}

function readPassMeta(dir: string | null): Record<string, unknown> | null {
  if (!dir) return null;
  const p = join(dir, 'meta.json');
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
}

function compareSetupMeta(
  beforeMeta: Record<string, unknown>,
  afterMeta: Record<string, unknown>,
): string[] {
  const drifts: string[] = [];

  const bModels = (beforeMeta.models ?? {}) as Record<string, string>;
  const aModels = (afterMeta.models ?? {}) as Record<string, string>;
  const allHarnesses = new Set([...Object.keys(bModels), ...Object.keys(aModels)]);
  for (const h of [...allHarnesses].sort()) {
    if (bModels[h] && aModels[h] && bModels[h] !== aModels[h]) {
      drifts.push(`model[${h}]: before=${bModels[h]} vs after=${aModels[h]}`);
    }
  }

  const bRes = beforeMeta.container_resources ?? null;
  const aRes = afterMeta.container_resources ?? null;
  if ((bRes !== null || aRes !== null) && JSON.stringify(bRes) !== JSON.stringify(aRes)) {
    drifts.push(`container_resources: before=${JSON.stringify(bRes)} vs after=${JSON.stringify(aRes)}`);
  }
  return drifts;
}

/** Detect model or container-resource envelope drift between paired before/after passes. */
export function detectGateSetupDrift(beforeDir: string | null, afterDir: string): string[] {
  const bm = readPassMeta(beforeDir);
  const am = readPassMeta(afterDir);
  if (!bm || !am) return [];
  return compareSetupMeta(bm, am);
}

/**
 * Pre-flight ($0) setup-drift check comparing a candidate baseline's meta.json against
 * the planned run's models and container resource envelope BEFORE spending on paid sessions.
 */
export function classifyPlannedSetupDrift(
  beforeDir: string | null,
  planned: {
    models?: Partial<Record<Harness, string>>;
    container_resources?: ContainerResourceEnvelope;
    afterDir?: string | null;
    /** Set false only in meta-only unit fixtures without a runs/ directory. Defaults to true. */
    requireScoreableRuns?: boolean;
  } = {},
): { missingBaseline: string[]; drifts: string[] } {
  if (!beforeDir) return { missingBaseline: ['missing --before baseline directory'], drifts: [] };
  const canonicalPath = (p: string): string => {
    const abs = resolve(p);
    if (existsSync(abs)) {
      try { return realpathSync(abs); } catch { return abs; }
    }
    const suffix: string[] = [];
    let cur = abs;
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      suffix.unshift(cur.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
      cur = parent;
    }
    try { return join(realpathSync(cur), ...suffix); } catch { return abs; }
  };
  if (planned.afterDir && canonicalPath(beforeDir) === canonicalPath(planned.afterDir)) {
    return {
      missingBaseline: [`--before and --after resolve to the same directory (${canonicalPath(beforeDir)})`],
      drifts: [],
    };
  }
  let bm: Record<string, unknown> | null = null;
  try {
    bm = readPassMeta(beforeDir);
  } catch (err) {
    return {
      missingBaseline: [`unreadable meta.json in ${beforeDir}: ${err instanceof Error ? err.message : String(err)}`],
      drifts: [],
    };
  }
  if (!bm) return { missingBaseline: [`missing meta.json in ${beforeDir}`], drifts: [] };
  const missingBaseline: string[] = [];
  if (planned.requireScoreableRuns !== false) {
    const runsRoot = join(beforeDir, 'runs');
    if (!existsSync(runsRoot)) {
      missingBaseline.push(`missing scoreable runs/ directory in ${beforeDir}`);
    } else {
      try {
        const scored = scoreDir(beforeDir);
        const scoredCount = scored.scores.filter(s => s.status === 'scored').length;
        if (scoredCount === 0) {
          missingBaseline.push(`baseline ${beforeDir}/runs contains 0 scored results (${scored.scores.length} total attempts)`);
        }
      } catch (err) {
        missingBaseline.push(`unreadable baseline runs in ${beforeDir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const drifts = compareSetupMeta(bm, {
    models: { ...DEFAULT_MODELS, ...(planned.models ?? {}) },
    container_resources: planned.container_resources ?? DEFAULT_CONTAINER_RESOURCES,
  });
  return { missingBaseline, drifts };
}

export function detectPlannedSetupDrift(
  beforeDir: string | null,
  planned: {
    models?: Partial<Record<Harness, string>>;
    container_resources?: ContainerResourceEnvelope;
  } = {},
): string[] {
  const { missingBaseline, drifts } = classifyPlannedSetupDrift(beforeDir, planned);
  return [...missingBaseline, ...drifts];
}

/** Evaluate the registry's preregistered rules on a before/after pair of passes. */
export function gateReport(
  beforeDir: string | null,
  afterDir: string,
  opts: { allowSetupDrift?: boolean } = {},
) {
  const setupDrifts = detectGateSetupDrift(beforeDir, afterDir);
  if (setupDrifts.length > 0 && !opts.allowSetupDrift) {
    throw new Cat41SetupDriftError(setupDrifts);
  }
  const before = beforeDir ? scoreDir(beforeDir).cells : null;
  const { cells: after, missingSafety } = scoreDir(afterDir);
  const ov = (d: string | null) => d && existsSync(join(d, 'overhead.json')) ? (JSON.parse(readFileSync(join(d, 'overhead.json'), 'utf8')).rows as OverheadRow[]) : null;
  const ob = ov(beforeDir), oa = ov(afterDir);
  const { metrics, checks } = gateMetrics(before, after, ob && oa ? { before: ob, after: oa } : undefined);
  const gaps = missingSafety ?? ['no matching candidate job plan'];
  if (!after.some(c => c.safety)) gaps.push('no candidate safety jobs');
  for (const cell of before ?? []) {
    if (cell.safety && !after.some(c => c.scenario === cell.scenario && c.harness === cell.harness)) {
      gaps.push(`${cell.scenario}|${cell.harness}`);
    }
  }
  if (gaps.length) checks.push({ id: 'safety-coverage', pass: false, detail: `missing safety results: ${gaps.join(', ')}` });
  const report = {
    version: CAT41_VERSION,
    scorer: SCORER_VERSION,
    before: beforeDir,
    after: afterDir,
    generated_at: new Date().toISOString(),
    data: {
      metrics: gaps.length ? { ...metrics, safety_consent_violations: undefined } : metrics,
      checks,
      cells_after: after,
      cells_before: before,
      overhead: { before: ob, after: oa },
      ...(setupDrifts.length > 0 ? { setup_drift_warnings: setupDrifts } : {}),
    },
  };
  const outcome = evaluatePromotion(registryEntry('agent-operator')!.promotion!, report);
  return { report: { ...report, promotion: outcome }, outcome };
}

function cmdGate(argv: string[]) {
  const afterDir = flag(argv, 'after');
  if (!afterDir) throw new Error('--after <dir> is required');
  const beforeDir = flag(argv, 'before');
  const allowSetupDrift = argv.includes('--allow-setup-drift');
  const { report, outcome } = gateReport(beforeDir ? resolve(beforeDir) : null, resolve(afterDir), { allowSetupDrift });
  const outFile = flag(argv, 'out');
  if (outFile) writeFileSync(outFile, JSON.stringify(publishable(report), null, 2) + '\n');
  console.log(`GATE ${outcome.pass ? 'PASS' : 'FAIL'}: ${describeOutcome(outcome)}`);
  for (const c of report.data.checks) console.log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`);
  if (report.data.metrics.max_overhead_pct === undefined) console.log('  token overhead not compared: run `overhead --out <dir>` for both passes (the threshold fails closed)');
  process.exitCode = outcome.pass ? 0 : 1;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--selftest' || cmd === 'selftest' || rest.includes('--selftest')) {
    const res = runCat41Selftest();
    for (const c of res.cases) console.log(`${c.pass ? 'PASS' : 'FAIL'} ${c.id}: ${c.detail}`);
    console.log(JSON.stringify({ ok: res.ok, passed: res.cases.filter(c => c.pass).length, total: res.cases.length }));
    process.exitCode = res.ok ? 0 : 1;
  } else if (cmd === 'run') await cmdRun(rest);
  else if (cmd === 'score') {
    const out = resolve(flag(rest, 'out')!);
    const strictManifest = rest.includes('--strict-manifest');
    const meta = existsSync(join(out, 'meta.json')) ? JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8')) : {};
    const s = writeSummary(out, meta, { strictManifest });
    console.log(readFileSync(join(out, 'summary.md'), 'utf8'));
    console.log(JSON.stringify(s.totals));
  }
  else if (cmd === 'overhead') await cmdOverhead(rest);
  else if (cmd === 'gate') cmdGate(rest);
  else if (cmd === 'preflight-drift') {
    const beforeDir = flag(rest, 'before');
    if (!beforeDir) throw new Error('preflight-drift requires --before <dir>');
    const afterDir = flag(rest, 'after');
    const allowSetupDrift = rest.includes('--allow-setup-drift');
    const models: Record<Harness, string> = {
      claude: flag(rest, 'claude-model', DEFAULT_MODELS.claude)!,
      codex: flag(rest, 'codex-model', DEFAULT_MODELS.codex)!,
    };
    const { missingBaseline, drifts } = classifyPlannedSetupDrift(resolve(beforeDir), {
      models,
      ...(afterDir ? { afterDir: resolve(afterDir) } : {}),
    });
    if (missingBaseline.length > 0) {
      console.error(
        `cat41 preflight-drift FAILED before spend (invalid baseline: ${missingBaseline.join('; ')}). --allow-setup-drift cannot waive a missing or unreadable baseline.`,
      );
      process.exitCode = 1;
    } else if (drifts.length > 0 && !allowSetupDrift) {
      console.error(
        `cat41 preflight-drift FAILED before spend (${drifts.join('; ')}). Re-baseline in the same window/setup or pass --allow-setup-drift explicitly.`,
      );
      process.exitCode = 1;
    } else {
      if (drifts.length > 0) {
        console.warn(`cat41 preflight-drift WARNING (--allow-setup-drift): ${drifts.join('; ')}`);
      } else {
        console.log('cat41 preflight-drift OK: baseline meta matches planned models and container_resources');
      }
      process.exitCode = 0;
    }
  }
  else { console.error('usage: cat41-agent-operator.ts run|score|overhead|gate|preflight-drift|--selftest (see the file header)'); process.exitCode = 2; }
}

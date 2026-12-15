#!/usr/bin/env bun
/**
 * Landed-fix checks: free, keyless, fail-first behavior checks for gbrain fixes that landed with no nightly check
 * covering them. Each check names the gbrain pull request whose behavior it pins, opens its own scratch brain on the
 * engine GBRAIN_EVAL_ENGINE names (pglite, postgres or rust), writes invented text only, proves a control step first,
 * then probes the fixed behavior through gbrain's own code or its CLI.
 *
 *   GBRAIN_EVAL_ENGINE=postgres LIFECYCLE_PG_URL=<postgres admin url> \
 *     bun eval/runner/landed-fix-checks.ts --gbrain ../gbrain@<ref> [--only id,id] [--json out.json]
 *
 * Every check was run on the parent commit of its fix (or the current master with the fix reverted) and on gbrain
 * master, and must fail on the first and pass on the second; the check's `fix` field records the pull request, the fix
 * commit and the pre-fix build. Checks live in eval/runner/landed-fixes/.
 *
 * Statuses, per check and per step:
 *   pass                            the behavior held.
 *   fail                            the behavior broke, a control failed, or the check hung past its time limit.
 *   engine_not_supported_by_runner  the Rust engine refused a step with gbrain's typed engine_capability_missing
 *                                   (its raw SQL refusal included; the same refusal on PGLite or Postgres is a fail),
 *                                   or the check
 *                                   declares that this engine skips the code path silently (so an unchanged answer
 *                                   would prove nothing). Reported as NOT COVERED, never a pass and never a fail.
 * A check takes its worst step: fail, then engine_not_supported_by_runner, then pass.
 *
 * Exit 0 when every check passed, 1 when one failed, 69 (EVAL_ENGINE_REFUSED_EXIT) when none failed but the engine could
 * not open or a check was not covered. A harness error also exits 1. No model or embedding call is made: every write
 * is keyword-only with embeddings disabled, and provider keys are removed from the environment (CLI children get an
 * allowlisted environment with none). A fetch guard in this process refuses any request that leaves the machine and
 * any redirect (the count is printed); it does not reach CLI child processes, which rely on the missing keys. GIT_*
 * variables are removed so fixture git commands stay inside their scratch directories.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SQL } from 'bun';
import type { BrainEngine } from 'gbrain/engine';
import { gbrainSpecFrom, importGbrain, overlaySummary, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import {
  EVAL_ENGINE_REFUSED_EXIT, EvalEngineUnavailable, cliEngineConfig, evalEngineKind, isCapabilityMissing, openScratchEvalEngine, preflightEvalEngine,
  refuseEvalEngine, rustAddonIdentity, rustEngineEnv, type EvalEngineKind,
} from './eval-engine.ts';

export const ENGINE_NOT_SUPPORTED_BY_RUNNER = 'engine_not_supported_by_runner' as const;
export type CheckStatus = 'pass' | 'fail' | typeof ENGINE_NOT_SUPPORTED_BY_RUNNER;

export interface CheckStep { step: string; status: CheckStatus; detail: string; control?: boolean }

/** The gbrain pull request a check pins, and the two builds it was proven on. */
export interface FixRef {
  /** gbrain pull request number. */
  pr: number;
  /** The squash commit of the fix on gbrain master. */
  fix_commit: string;
  /** The build the check must fail on, as a full commit SHA first: the fix commit's parent, or master with the fix reverted (say which in parentheses). */
  pre_fix: string;
}

export interface CheckResult { id: string; title: string; bug: string; fix: FixRef; engine: EvalEngineKind; status: CheckStatus; ms: number; steps: CheckStep[] }

/** The result of one gbrain CLI call made by a check. */
export interface CliResult { code: number | null; stdout: string; stderr: string }

/** A brain the gbrain CLI can open: config.json under the check's GBRAIN_HOME points at it. */
export interface CliBrain {
  /** Run `gbrain <args>` (the build under test's src/cli.ts) against this brain, keyless, with a time limit. */
  run(args: readonly string[], o?: { env?: Record<string, string>; input?: string; timeoutMs?: number; cwd?: string }): CliResult;
  /** The engine config written to config.json. */
  config: Record<string, unknown>;
}

export interface CheckContext {
  kind: EvalEngineKind;
  /** The in-process scratch brain. A check with `cliOnly` gets no engine and must not touch this. */
  engine: BrainEngine;
  /** A throwaway directory for this check (also its GBRAIN_HOME), removed after the check. */
  home: string;
  /** The gbrain build root under test. */
  root: string;
  /** Import a module of the gbrain under test, for example `src/core/operations.ts`. */
  load<T = Record<string, unknown>>(subpath: string): Promise<T>;
  /** Create (once) and return an on-disk brain of this engine that the CLI opens. */
  cliBrain(): Promise<CliBrain>;
}

export interface LandedFixCheck {
  id: string;
  title: string;
  /** The bug in one plain sentence, as a user would notice it. */
  bug: string;
  fix: FixRef;
  /** The check uses the CLI only, so no in-process engine is opened (a Rust store allows one process at a time). */
  cliOnly?: boolean;
  /**
   * Engines on which the fixed code path is skipped silently (for example a reader that returns its input unchanged
   * when the engine has no raw SQL), with the reason. The check is reported NOT COVERED there without running, because
   * an unchanged answer would read as a pass.
   */
  notCoveredOn?: Partial<Record<EvalEngineKind, string>>;
  /** Hard limit for the whole check; past it the check fails as a hang. */
  timeoutMs?: number;
  run(ctx: CheckContext, record: (s: CheckStep) => void): Promise<void>;
}

export const DEFAULT_TIMEOUT_MS = 180_000;
const RANK: Record<CheckStatus, number> = { fail: 2, [ENGINE_NOT_SUPPORTED_BY_RUNNER]: 1, pass: 0 };

/** The check's status: its worst step. A check with no steps failed to report anything, so it fails. */
export function checkStatus(steps: readonly CheckStep[]): CheckStatus {
  if (steps.length === 0) return 'fail';
  return steps.reduce<CheckStatus>((worst, s) => (RANK[s.status] > RANK[worst] ? s.status : worst), 'pass');
}

/**
 * Whether an error is gbrain's typed engine refusal on the Rust engine. Only the Rust engine refuses members today, so
 * the same refusal on PGLite or Postgres is a real failure, never NOT COVERED. Text-only errors (CLI output, MCP tool
 * errors) count only when they carry gbrain's refusal sentence, not merely the code name.
 */
export const REFUSAL_TEXT = /engine_capability_missing\]?:?\s*This brain's engine does not support/;
export function isEngineRefusal(kind: EvalEngineKind, e: unknown): boolean {
  if (kind !== 'rust') return false;
  return isCapabilityMissing(e) || REFUSAL_TEXT.test(e instanceof Error ? e.message : String(e));
}

export const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, 500);

/**
 * Run `body` as one named step. A typed engine refusal records engine_not_supported_by_runner; any other error records
 * a fail. A control step proves the setup did what the probe needs, so its failure is a fail of the harness setup and
 * its detail says so.
 */
export async function step(kind: EvalEngineKind, record: (s: CheckStep) => void, name: string, body: () => Promise<CheckStep | string | void>,
  o: { control?: boolean } = {}): Promise<CheckStep> {
  let out: CheckStep;
  try {
    const got = await body();
    out = typeof got === 'object' && got ? got : { step: name, status: 'pass', detail: typeof got === 'string' ? got : 'held' };
  } catch (e) {
    out = isEngineRefusal(kind, e)
      ? { step: name, status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: `NOT COVERED: the ${kind} engine refused with engine_capability_missing: ${oneLine(e)}` }
      : { step: name, status: 'fail', detail: `${o.control ? 'control failed, so the probe cannot be judged: ' : ''}${oneLine(e)}` };
  }
  if (o.control) out.control = true;
  record(out);
  return out;
}

/** Throw a plain-English failure when `ok` is false. */
export function expectThat(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** Stable JSON for comparisons and failure text. */
export const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

/** Fail with "expected X, got Y" unless `actual` and `expected` serialize the same. */
export function expectSame(actual: unknown, expected: unknown, what: string): void {
  const a = show(actual), e = show(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

export type OpenEngine = (check: LandedFixCheck) => Promise<{ engine: BrainEngine; close(): Promise<void> }>;

/** Makes the CLI brain for one check under `home`; `drop` removes any store outside `home` (a Postgres database). */
export type OpenCliBrain = (check: LandedFixCheck, home: string) => Promise<{ brain: CliBrain; drop(): Promise<void> }>;

const ENV_CLEARED = ['DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;

const noCliBrain: OpenCliBrain = async () => { throw new Error('this run has no CLI brain factory'); };

/**
 * Run each check on a fresh brain from `open`, under its own GBRAIN_HOME (gbrain keeps host identity, locks and config
 * there), with its time limit. The limit is checked while the check awaits; a blocking CLI call is bounded by its own
 * kill deadline instead. A hung check is a fail: its brain and CLI brain get a bounded cleanup, and every later check
 * reports "not run" (a fail), because the hung work may still be running in this process. A check that declares this
 * engine in `notCoveredOn` is not run and reports NOT COVERED with its reason.
 */
export async function runLandedFixChecks(o: { kind: EvalEngineKind; root?: string; checks: readonly LandedFixCheck[]; open: OpenEngine; openCli?: OpenCliBrain; load: CheckContext['load'] }): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of o.checks) {
    const steps: CheckStep[] = [];
    const t0 = Date.now();
    const skip = check.notCoveredOn?.[o.kind];
    if (skip) {
      steps.push({ step: 'engine', status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: `NOT COVERED on ${o.kind}: ${skip}` });
      results.push({ id: check.id, title: check.title, bug: check.bug, fix: check.fix, engine: o.kind, status: checkStatus(steps), ms: 0, steps });
      continue;
    }
    const limit = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const home = mkdtempSync(join(tmpdir(), `landed-fix-${check.id}-`));
    const saved: Record<string, string | undefined> = { GBRAIN_HOME: process.env.GBRAIN_HOME };
    for (const k of ENV_CLEARED) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.GBRAIN_HOME = home;
    let brain: Awaited<ReturnType<OpenEngine>> | null = null;
    let cli: Awaited<ReturnType<OpenCliBrain>> | null = null;
    let hung = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cliBrain = async () => {
      cli ??= await (o.openCli ?? noCliBrain)(check, home);
      return cli.brain;
    };
    const work = (async () => {
      if (!check.cliOnly) brain = await o.open(check);
      const engine = brain ? brain.engine : new Proxy({}, { get() { throw new Error(`${check.id} is cliOnly and has no in-process engine`); } }) as BrainEngine;
      await check.run({ kind: o.kind, engine, home, root: o.root ?? '', load: o.load, cliBrain }, (s) => { if (!hung) steps.push(s); });
    })();
    const timeout = new Promise<'hang'>((r) => { timer = setTimeout(() => r('hang'), limit); });
    try {
      const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
      if (outcome === 'hang') {
        hung = true;
        steps.push({ step: 'time limit', status: 'fail', detail: `hang: the check did not finish within ${limit / 1000} s` });
      }
    } catch (e) {
      steps.push({ step: 'harness', status: isEngineRefusal(o.kind, e) ? ENGINE_NOT_SUPPORTED_BY_RUNNER : 'fail', detail: oneLine(e) });
    } finally {
      clearTimeout(timer);
    }
    if (hung) {
      // The hung work may still be running in this process, so no later check may share the process with it. Try a
      // bounded cleanup of what this check opened, then report every remaining check as not run (a fail).
      const bounded = (p: Promise<unknown>) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 15_000))]);
      if (cli) await bounded((cli as { drop(): Promise<void> }).drop());
      if (brain) await bounded((brain as { close(): Promise<void> }).close());
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      results.push({ id: check.id, title: check.title, bug: check.bug, fix: check.fix, engine: o.kind, status: checkStatus(steps), ms: Date.now() - t0, steps });
      for (const rest of o.checks.slice(o.checks.indexOf(check) + 1)) {
        results.push({ id: rest.id, title: rest.title, bug: rest.bug, fix: rest.fix, engine: o.kind, status: 'fail', ms: 0,
          steps: [{ step: 'not run', status: 'fail', detail: `not run: ${check.id} hung earlier in this process; run it alone with --only ${rest.id}` }] });
      }
      return results;
    }
    if (brain) {
      const persistence = await o.load<{ disposePersistenceConsumer?(e: BrainEngine): Promise<void> }>('src/core/persistence/service.ts').catch(() => ({}));
      await (persistence as { disposePersistenceConsumer?(e: BrainEngine): Promise<void> }).disposePersistenceConsumer?.((brain as { engine: BrainEngine }).engine).catch(() => {});
      await (brain as { close(): Promise<void> }).close().catch(() => {});
    }
    if (cli) await (cli as { drop(): Promise<void> }).drop().catch(() => {});
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(home, { recursive: true, force: true });
    results.push({ id: check.id, title: check.title, bug: check.bug, fix: check.fix, engine: o.kind, status: checkStatus(steps), ms: Date.now() - t0, steps });
  }
  return results;
}

/** Environment for a CLI child: no provider key, no inherited database URL, this check's home, startup hooks off. */
export function cliChildEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_EMBEDDING_DISABLED: '1',
    TZ: 'UTC', LANG: 'en_US.UTF-8', NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1', ...rustEngineEnv(),
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return { ...env, ...extra };
}

/**
 * The CLI brain factory: writes `<home>/.gbrain/config.json` for this engine (PGLite and Rust stores under `home`, a
 * fresh Postgres database through `pgAdminUrl`) with embeddings disabled, and brings the schema up with
 * `gbrain init --migrate-only --non-interactive`, the way a user's first run does.
 */
export function cliBrainFactory(gut: GbrainUnderTest, kind: EvalEngineKind, pgAdminUrl?: string): OpenCliBrain {
  return async (check, home) => {
    let drop = async () => {};
    let where: { databasePath?: string; databaseUrl?: string };
    if (kind === 'postgres') {
      if (!pgAdminUrl) throw new EvalEngineUnavailable('postgres', 'postgres_url_missing', 'The postgres CLI brain needs an admin URL.');
      const db = `fixcli_${check.id.replace(/-/g, '_')}`.slice(0, 40) + `_${process.pid}_${randomUUID().slice(0, 8)}`;
      const admin = new SQL(pgAdminUrl);
      await admin.unsafe(`CREATE DATABASE ${db}`);
      drop = async () => { await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {}); await admin.close().catch(() => {}); };
      const url = new URL(pgAdminUrl);
      url.pathname = `/${db}`;
      where = { databaseUrl: url.toString() };
    } else {
      where = { databasePath: join(home, `cli-brain.${kind}`) };
    }
    const config = { ...cliEngineConfig(kind, where), embedding_disabled: true, schema_pack: 'gbrain-base-v2' };
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
    const brain: CliBrain = {
      config,
      run(args, ro = {}) {
        const r = spawnSync(process.execPath, [join(gut.root, 'src/cli.ts'), ...args], {
          env: cliChildEnv(home, ro.env), cwd: ro.cwd ?? home, encoding: 'utf8', input: ro.input, timeout: ro.timeoutMs ?? 120_000, killSignal: 'SIGKILL',
        });
        return { code: r.status, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${r.error ? `\n[spawn] ${r.error.message}` : ''}` };
      },
    };
    const init = brain.run(['init', '--migrate-only', '--non-interactive'], { timeoutMs: 150_000 });
    if (init.code !== 0) {
      await drop();
      const out = `${init.stderr}\n${init.stdout}`;
      const tail = out.trim().split('\n').slice(-6).join(' | ').slice(0, 600);
      if (kind === 'rust' && REFUSAL_TEXT.test(out)) throw Object.assign(new Error(`gbrain init on a ${kind} CLI brain: ${tail}`), { code: 'engine_capability_missing' });
      throw new Error(`gbrain init --migrate-only on a ${kind} CLI brain exited ${init.code}: ${tail}`);
    }
    return { brain, drop };
  };
}

/** 1 when a check failed; else 69 when a check was not covered on this engine (so it never reads as a pass); else 0. */
export function exitCodeFor(results: readonly CheckResult[]): number {
  if (results.some((r) => r.status === 'fail')) return 1;
  return results.some((r) => r.status === ENGINE_NOT_SUPPORTED_BY_RUNNER) ? EVAL_ENGINE_REFUSED_EXIT : 0;
}

export function renderResults(results: readonly CheckResult[]): string {
  const label = (s: CheckStatus) => (s === ENGINE_NOT_SUPPORTED_BY_RUNNER ? 'NOT COVERED' : s.toUpperCase());
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${label(r.status).padEnd(11)} ${r.engine.padEnd(8)} ${r.id} [gbrain #${r.fix.pr}] (${r.ms} ms): ${r.title}`);
    for (const s of r.steps) lines.push(`    ${label(s.status).padEnd(11)} ${s.control ? '[control] ' : ''}${s.step}: ${s.detail}`);
  }
  return lines.join('\n');
}

// ─── Keyless guard ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Loopback hosts the fetch guard lets through (a local Postgres never goes through fetch, but a local stub might). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/** Refuse every fetch that leaves the machine, so no model or embedding provider can be called. Returns the counter. */
export function installNetworkGuard(): { blocked: string[] } {
  const state = { blocked: [] as string[] };
  const real = globalThis.fetch;
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (!isLoopbackUrl(url)) {
      let host = 'unparsable';
      try { host = new URL(url).hostname; } catch { /* keep the placeholder */ }
      state.blocked.push(host);
      throw new Error(`landed-fix-checks: network call to ${host} refused (keyless run)`);
    }
    return real(input, { ...init, redirect: 'error' });
  }) as typeof fetch;
  globalThis.fetch = Object.assign(guarded, real);
  return state;
}

/** Provider keys a gbrain gateway could read; removed before any gbrain module loads. */
export const PROVIDER_KEY_PATTERN = /(_API_KEY|_API_TOKEN|_SECRET_KEY|^ANTHROPIC_|^OPENAI_|^VOYAGE_|^GEMINI_|^GOOGLE_API|^COHERE_|^PARTICLE_|^ZEROENTROPY_)/;

export function stripProviderKeys(env: Record<string, string | undefined> = process.env): string[] {
  const removed: string[] = [];
  for (const k of Object.keys(env)) if (PROVIDER_KEY_PATTERN.test(k)) { delete env[k]; removed.push(k); }
  return removed;
}

/**
 * Git variables a hook or shell can set (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_*) would point a check's
 * fixture `git -C <scratch>` at the caller's repository; remove them, and system config, before any check runs.
 */
export function stripGitEnv(env: Record<string, string | undefined> = process.env): string[] {
  const removed = Object.keys(env).filter((k) => k.startsWith('GIT_'));
  for (const k of removed) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = '1';
  return removed;
}

// ─── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function flag(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at >= 0) return argv[at + 1];
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function selectChecks(all: readonly LandedFixCheck[], only: string | undefined): LandedFixCheck[] {
  if (only === undefined) return [...all];
  const want = only.split(',').map((s) => s.trim()).filter(Boolean);
  if (!want.length) throw new Error('--only names no check; give one or more check ids, comma-separated');
  const unknown = want.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`--only names unknown checks: ${unknown.join(', ')}. Known: ${all.map((c) => c.id).join(', ')}`);
  return all.filter((c) => want.includes(c.id));
}

async function main(argv: string[]): Promise<number> {
  stripProviderKeys();
  stripGitEnv();
  process.env.GBRAIN_EMBEDDING_DISABLED = '1';
  const guard = installNetworkGuard();
  const kind = evalEngineKind();
  const pgAdminUrl = flag(argv, '--pg-url') ?? process.env.LIFECYCLE_PG_URL?.trim() ?? undefined;
  const gut: GbrainUnderTest = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const { LANDED_FIX_CHECKS } = await import('./landed-fixes/index.ts');
  const checks = selectChecks(LANDED_FIX_CHECKS, flag(argv, '--only'));
  try {
    if (kind === 'postgres' && !pgAdminUrl) throw new EvalEngineUnavailable('postgres', 'postgres_url_missing', 'The postgres engine needs an admin URL (--pg-url or LIFECYCLE_PG_URL).');
    await preflightEvalEngine(gut, kind);
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'landed-fix-checks');
    throw e;
  }
  const load = <T,>(subpath: string) => importGbrain<T>(gut, subpath);
  const open: OpenEngine = (check) => openScratchEvalEngine({ gut, kind, label: `fix_${check.id.replace(/-/g, '_')}`.slice(0, 40), pgAdminUrl });
  const started = new Date().toISOString();
  const results = await runLandedFixChecks({ kind, root: gut.root, checks, open, openCli: cliBrainFactory(gut, kind, pgAdminUrl), load });
  const summary = overlaySummary(gut);
  console.log(`gbrain under test: ${gut.version}${summary ? ` at ${String(summary.commit).slice(0, 12)}` : ' (pinned dependency)'}; engine ${kind}`);
  console.log(renderResults(results));
  console.log(`network calls refused: ${guard.blocked.length}`);
  const out = flag(argv, '--json');
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({
      runner: 'landed-fix-checks', started, finished: new Date().toISOString(), engine: kind,
      gbrain_under_test: { version: gut.version, overlay: summary, rust_addon: kind === 'rust' ? rustAddonIdentity(gut) : null },
      network_calls_refused: guard.blocked.length, exit_code: exitCodeFor(results), results,
    }, null, 2)}\n`);
  }
  return exitCodeFor(results);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`landed-fix-checks: harness error (counted as a fail): ${oneLine(e)}`);
    process.exit(1);
  });
}

#!/usr/bin/env bun
/**
 * Missed-bug checks: free, keyless behavior checks for gbrain bugs that the nightly Cat 22, 37, 38 and 39 checks did
 * not catch. Each check opens its own scratch brain on the engine GBRAIN_EVAL_ENGINE names (pglite, postgres or rust),
 * writes invented text only, proves a control step first, then probes the broken behavior through gbrain's own code.
 *
 *   GBRAIN_EVAL_ENGINE=postgres LIFECYCLE_PG_URL=<postgres admin url> \
 *     bun eval/runner/missed-bug-checks.ts --gbrain ../gbrain@<ref> [--only id,id] [--json out.json]
 *
 * Checks (eval/runner/missed-bugs/):
 *   facts-private-claim-stays-private  a fact a newer extraction made private does not turn world-visible again when an
 *                                      older extraction of the same page is applied after it.
 *   facts-forget-stays-forgotten       a fact a forget replaced does not read as active again when a fact pass runs in
 *                                      the gap between the forget's expiry and its Markdown edit.
 *   facts-stale-bad-entry-ignored      an older extraction entry with a bad setting does not mark the page "not
 *                                      extractable", so later extraction runs do not skip it.
 *   citations-crlf-line-endings        a page saved with Windows line endings (CRLF) does not show a private citation to a
 *                                      reader who cannot read the cited page.
 *   citations-slug-alias               a citation that names an old path of a private page (a rename alias) is hidden,
 *                                      and a bare word that aliases a private page reads like any unknown bare word.
 *   citations-entity-timeline          entity_timeline hides a timeline entry whose source is a page the reader cannot
 *                                      read, as get_timeline already does.
 *
 * Statuses, per check and per step:
 *   pass                            the behavior held.
 *   fail                            the behavior broke, a control failed, or the check hung past its time limit.
 *   engine_not_supported_by_runner  the engine refused a step with its typed engine_capability_missing (the Rust
 *                                   engine's raw SQL refusal included), or refuses every remote caller. Reported as
 *                                   NOT COVERED, never a pass and never a fail.
 * A check takes its worst step: fail, then engine_not_supported_by_runner, then pass.
 *
 * Exit 0 when every check passed, 1 when one failed, 69 (EVAL_ENGINE_REFUSED_EXIT) when none failed but the engine could
 * not open or a check was not covered. A harness error also exits 1. No model or embedding call is made: every write
 * is keyword-only with embeddings disabled, provider keys are removed from the environment, and a fetch guard refuses
 * any request that leaves the machine (the count is printed).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { gbrainSpecFrom, importGbrain, overlaySummary, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import {
  EVAL_ENGINE_REFUSED_EXIT, EvalEngineUnavailable, evalEngineKind, isCapabilityMissing, openScratchEvalEngine, preflightEvalEngine, refuseEvalEngine,
  rustAddonIdentity, type EvalEngineKind,
} from './eval-engine.ts';

export const ENGINE_NOT_SUPPORTED_BY_RUNNER = 'engine_not_supported_by_runner' as const;
export type CheckStatus = 'pass' | 'fail' | typeof ENGINE_NOT_SUPPORTED_BY_RUNNER;

export interface CheckStep { step: string; status: CheckStatus; detail: string; control?: boolean }

export interface CheckResult { id: string; title: string; bug: string; engine: EvalEngineKind; status: CheckStatus; ms: number; steps: CheckStep[] }

export interface CheckContext {
  kind: EvalEngineKind;
  engine: BrainEngine;
  /** A throwaway directory for this check (also its GBRAIN_HOME), removed after the check. */
  home: string;
  /** Import a module of the gbrain under test, for example `src/core/operations.ts`. */
  load<T = Record<string, unknown>>(subpath: string): Promise<T>;
}

export interface MissedBugCheck {
  id: string;
  title: string;
  /** The bug in one plain sentence, as a user would notice it. */
  bug: string;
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
    out = isCapabilityMissing(e) || /engine_capability_missing/.test(oneLine(e))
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

export type OpenEngine = (check: MissedBugCheck) => Promise<{ engine: BrainEngine; close(): Promise<void> }>;

const ENV_CLEARED = ['DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;

/**
 * Run each check on a fresh brain from `open`, under its own GBRAIN_HOME (gbrain keeps host identity, locks and config
 * there), with its time limit. A hung check is a fail and its brain is not closed.
 */
export async function runMissedBugChecks(o: { kind: EvalEngineKind; checks: readonly MissedBugCheck[]; open: OpenEngine; load: CheckContext['load'] }): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of o.checks) {
    const steps: CheckStep[] = [];
    const t0 = Date.now();
    const limit = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const home = mkdtempSync(join(tmpdir(), `missed-bug-${check.id}-`));
    const saved: Record<string, string | undefined> = { GBRAIN_HOME: process.env.GBRAIN_HOME };
    for (const k of ENV_CLEARED) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.GBRAIN_HOME = home;
    let brain: Awaited<ReturnType<OpenEngine>> | null = null;
    let hung = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      brain = await o.open(check);
      await check.run({ kind: o.kind, engine: brain.engine, home, load: o.load }, (s) => { if (!hung) steps.push(s); });
    })();
    const timeout = new Promise<'hang'>((r) => { timer = setTimeout(() => r('hang'), limit); });
    try {
      const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
      if (outcome === 'hang') {
        hung = true;
        steps.push({ step: 'time limit', status: 'fail', detail: `hang: the check did not finish within ${limit / 1000} s` });
      }
    } catch (e) {
      steps.push({ step: 'harness', status: isCapabilityMissing(e) ? ENGINE_NOT_SUPPORTED_BY_RUNNER : 'fail', detail: oneLine(e) });
    } finally {
      clearTimeout(timer);
    }
    if (!hung && brain) {
      const persistence = await o.load<{ disposePersistenceConsumer?(e: BrainEngine): Promise<void> }>('src/core/persistence/service.ts').catch(() => ({}));
      await (persistence as { disposePersistenceConsumer?(e: BrainEngine): Promise<void> }).disposePersistenceConsumer?.((brain as { engine: BrainEngine }).engine).catch(() => {});
      await (brain as { close(): Promise<void> }).close().catch(() => {});
    }
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (!hung) rmSync(home, { recursive: true, force: true });
    results.push({ id: check.id, title: check.title, bug: check.bug, engine: o.kind, status: checkStatus(steps), ms: Date.now() - t0, steps });
  }
  return results;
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
    lines.push(`${label(r.status).padEnd(11)} ${r.engine.padEnd(8)} ${r.id} (${r.ms} ms): ${r.title}`);
    for (const s of r.steps) lines.push(`    ${label(s.status).padEnd(11)} ${s.control ? '[control] ' : ''}${s.step}: ${s.detail}`);
  }
  return lines.join('\n');
}

// ─── Keyless guard ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Loopback hosts the fetch guard lets through (a local Postgres never goes through fetch, but a local stub might). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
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
      throw new Error(`missed-bug-checks: network call to ${host} refused (keyless run)`);
    }
    return real(input, init);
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

// ─── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function flag(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at >= 0) return argv[at + 1];
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
}

export function selectChecks(all: readonly MissedBugCheck[], only: string | undefined): MissedBugCheck[] {
  if (!only) return [...all];
  const want = only.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = want.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`--only names unknown checks: ${unknown.join(', ')}. Known: ${all.map((c) => c.id).join(', ')}`);
  return all.filter((c) => want.includes(c.id));
}

async function main(argv: string[]): Promise<number> {
  stripProviderKeys();
  process.env.GBRAIN_EMBEDDING_DISABLED = '1';
  const guard = installNetworkGuard();
  const kind = evalEngineKind();
  const pgAdminUrl = flag(argv, '--pg-url') ?? process.env.LIFECYCLE_PG_URL?.trim() ?? undefined;
  const gut: GbrainUnderTest = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const { MISSED_BUG_CHECKS } = await import('./missed-bugs/index.ts');
  const checks = selectChecks(MISSED_BUG_CHECKS, flag(argv, '--only'));
  try {
    if (kind === 'postgres' && !pgAdminUrl) throw new EvalEngineUnavailable('postgres', 'postgres_url_missing', 'The postgres engine needs an admin URL (--pg-url or LIFECYCLE_PG_URL).');
    await preflightEvalEngine(gut, kind);
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'missed-bug-checks');
    throw e;
  }
  const load = <T,>(subpath: string) => importGbrain<T>(gut, subpath);
  const open: OpenEngine = (check) => openScratchEvalEngine({ gut, kind, label: `missed_${check.id.replace(/-/g, '_')}`.slice(0, 40), pgAdminUrl });
  const started = new Date().toISOString();
  const results = await runMissedBugChecks({ kind, checks, open, load });
  const summary = overlaySummary(gut);
  console.log(`gbrain under test: ${gut.version}${summary ? ` at ${String(summary.commit).slice(0, 12)}` : ' (pinned dependency)'}; engine ${kind}`);
  console.log(renderResults(results));
  console.log(`network calls refused: ${guard.blocked.length}`);
  const out = flag(argv, '--json');
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({
      runner: 'missed-bug-checks', started, finished: new Date().toISOString(), engine: kind,
      gbrain_under_test: { version: gut.version, overlay: summary, rust_addon: kind === 'rust' ? rustAddonIdentity(gut) : null },
      network_calls_refused: guard.blocked.length, exit_code: exitCodeFor(results), results,
    }, null, 2)}\n`);
  }
  return exitCodeFor(results);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`missed-bug-checks: harness error (counted as a fail): ${oneLine(e)}`);
    process.exit(1);
  });
}

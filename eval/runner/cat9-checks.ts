/**
 * Cat 9 free checks: build a brain from a scenario's `setup`, then run its
 * `checks` with the gbrain CLI and compare the output to a fixed expectation.
 * No agent, no judge, no provider key.
 *
 * A Cat 9 scenario (eval/runner/cat9-workflows.ts WorkflowScenario) may carry
 * two optional fields next to its judged rubric:
 *
 *   setup   steps that build the brain state the scenario needs, in order:
 *           { run: [argv...], stdin?, brain?, capture?, allow_fail? } runs
 *           `gbrain <argv>`; { capture_time: name } records the current time;
 *           { remove_datastore: brain } moves a brain's PGLite directory away.
 *   checks  { id, description, run, expect, requires?, known_failure? }: one
 *           CLI call and the result it must give. `expect` is mechanical
 *           (exit code, JSON paths, text that must or must not appear), so the
 *           same output always gives the same verdict.
 *
 * Each scenario gets fresh brains (one PGLite brain per name used, `A` by
 * default) under a throwaway GBRAIN_HOME and its own copy of the fixture
 * corpus, because gbrain writes ownership markers into a source folder. Every
 * provider key is removed from the child environment, so a brain is
 * keyword-only. A check or step that needs something the free run cannot give
 * (an embedding provider, a model, a running MCP server, an injected fault, a
 * hand-built fixture) lists it in `requires` and is reported as not run, with
 * that reason, never as a pass.
 *
 * Verdicts per check: pass; fail; expected_fail (failed on an audit finding
 * named in known_failure); unexpected_pass (a known failure now passes, so the
 * finding may be fixed); not_run; error (the harness could not run it, for
 * example a setup step failed). A known failure is a label for the reader: it
 * never turns a fail into a pass.
 *
 * Usage: bun eval/runner/cat9-workflows.ts --checks [--gbrain <checkout>[@ref]] [--scenarios <file>] [--only id,id] [--output <dir>] [--json]
 */
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { HERMETIC_KEY_PATTERN, HERMETIC_STRIPPED_KEYS, redactUrlPasswords } from './hermetic-env.ts';

// ─── Types ────────────────────────────────────────────────────────────

/** Things a free run does not have. A check or step that needs one is not run. */
export const CAT9_REQUIREMENTS = ['embeddings', 'llm', 'mcp_server', 'fault_injection', 'postgres', 'sql_scan', 'fixture_build'] as const;
export type Cat9Requirement = typeof CAT9_REQUIREMENTS[number];

export const REQUIREMENT_REASONS: Record<Cat9Requirement, string> = {
  embeddings: 'needs an embedding provider key (a keyed brain); the free run is keyword-only',
  llm: 'needs a model call; the free run sends none',
  mcp_server: 'needs a long-running `gbrain serve` and an MCP client; the free run calls the CLI only',
  fault_injection: 'needs a lookup failure injected into gbrain; the free run has no fault hook',
  postgres: 'needs a Postgres engine; the free run uses PGLite',
  sql_scan: 'needs a direct SQL scan of the brain; the free run reads the CLI only',
  fixture_build: 'needs a brain state the free runner does not build yet (see the setup note)',
};

export interface Cat9RunStep {
  /** gbrain argv without the leading `gbrain`. `{corpus}`, `{home:<brain>}` and captured `{name}` are substituted. */
  run: string[];
  /** File fed to stdin, relative to the corpus copy (for example `puts/pat.md`). */
  stdin?: string;
  /** Named brain; default `A`. Each name is its own GBRAIN_HOME. */
  brain?: string;
  /** Captured variable name -> JSON path into stdout. */
  capture?: Record<string, string>;
  /** A setup step that may exit non-zero (setup only). */
  allow_fail?: boolean;
  requires?: Cat9Requirement[];
  note?: string;
}
export interface Cat9TimeStep { capture_time: string }
export interface Cat9RemoveDatastoreStep { remove_datastore: string }
export interface Cat9ManualStep { manual: string; requires: Cat9Requirement[] }
/** Read a JSON file the brain wrote (for example a source's ownership marker) and capture values from it. */
export interface Cat9ReadJsonStep { read_json: string; capture: Record<string, string> }
export type Cat9SetupStep = Cat9RunStep | Cat9TimeStep | Cat9RemoveDatastoreStep | Cat9ManualStep | Cat9ReadJsonStep;

export const SETUP_KINDS = ['run', 'capture_time', 'remove_datastore', 'manual', 'read_json'] as const;

export const JSON_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'exists', 'absent', 'empty', 'nonempty', 'includes', 'excludes', 'all_match', 'some_match', 'length'] as const;
export type Cat9JsonOp = typeof JSON_OPS[number];
/** Ops that compare against `value`; the rest take none. */
const OPS_WITH_VALUE = new Set<string>(['eq', 'ne', 'gt', 'gte', 'lt', 'includes', 'excludes', 'all_match', 'some_match', 'length']);
export const EXPECT_KEYS = ['exit', 'json', 'stdout_includes', 'stdout_excludes', 'stderr_excludes', 'output_includes', 'output_excludes', 'lines', 'datastore_absent'] as const;
export interface Cat9JsonAssertion { path: string; op: Cat9JsonOp; value?: unknown }

export interface Cat9Expect {
  exit?: 'zero' | 'nonzero';
  /** Assertions on stdout parsed as JSON (a parse failure fails every assertion). */
  json?: Cat9JsonAssertion[];
  stdout_includes?: string[];
  stdout_excludes?: string[];
  stderr_excludes?: string[];
  /** stdout and stderr together. */
  output_includes?: string[];
  output_excludes?: string[];
  /**
   * Rules for the output lines (stdout and stderr) that start with `prefix`,
   * for example the `Fix:` line of an error. At least one such line must exist.
   */
  lines?: Array<{ prefix: string; includes?: string[]; excludes?: string[] }>;
  /** The brain's PGLite directory must not exist after the call (no silent re-create). */
  datastore_absent?: string;
}

export interface Cat9Check extends Omit<Cat9RunStep, 'allow_fail' | 'run'> {
  id: string;
  /** What the check expects, in plain words (the audit's expectation). */
  description: string;
  /** Omitted, with `not_mechanized`, when no exact CLI call exists yet; such a check never runs. */
  run?: string[];
  expect?: Cat9Expect;
  /** Why the check has no `run` yet. */
  not_mechanized?: string;
  /** The audit finding this check is expected to fail on, at the audited build. */
  known_failure?: { finding: string; note: string };
}

export type Cat9CheckStatus = 'pass' | 'fail' | 'expected_fail' | 'unexpected_pass' | 'not_run' | 'error';

export interface Cat9CheckRow {
  scenario_id: string;
  check_id: string;
  status: Cat9CheckStatus;
  finding: string | null;
  /** Why it failed, was not run, or errored. Empty for a plain pass. */
  reasons: string[];
  exit_code: number | null;
  argv: string[] | null;
  /** First 600 characters of stdout and stderr, temp paths masked. */
  stdout_head?: string;
  stderr_head?: string;
}

export interface ExecResult { exit: number; stdout: string; stderr: string }
export type GbrainExec = (argv: string[], opts: { home: string; cwd: string; stdin?: string }) => ExecResult;

/** The checks-related part of a scenario; WorkflowScenario carries these as optional fields. */
export interface Cat9CheckedScenario {
  id: string;
  setup?: Cat9SetupStep[];
  checks?: Cat9Check[];
  requires?: Cat9Requirement[];
}

// ─── Pure helpers ─────────────────────────────────────────────────────

/**
 * Read a dotted path: `a.b`, `a.0.b`, `length` on an array, and `[*]` to map
 * the rest of the path over an array (`[*].slug` gives every slug).
 */
export function jsonPath(value: unknown, path: string): unknown {
  if (path === '' || path === '.') return value;
  const parts = path.replace(/\[\*\]/g, '.[*]').split('.').filter(p => p !== '');
  const walk = (v: unknown, i: number): unknown => {
    if (i >= parts.length) return v;
    const p = parts[i];
    if (p === '[*]') return Array.isArray(v) ? v.map(x => walk(x, i + 1)) : undefined;
    if (p === 'length' && (Array.isArray(v) || typeof v === 'string')) return walk(v.length, i + 1);
    if (v === null || typeof v !== 'object') return undefined;
    return walk((v as Record<string, unknown>)[p], i + 1);
  };
  return walk(value, 0);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One JSON assertion; returns a failure reason or null. */
export function checkJsonAssertion(doc: unknown, a: Cat9JsonAssertion): string | null {
  const got = jsonPath(doc, a.path);
  const show = (v: unknown) => { const s = JSON.stringify(v); return s === undefined ? 'undefined' : s.length > 160 ? `${s.slice(0, 160)}...` : s; };
  const fail = (why: string) => `json ${a.path} ${a.op}${a.value === undefined ? '' : ` ${show(a.value)}`}: ${why} (got ${show(got)})`;
  switch (a.op) {
    case 'eq': return same(got, a.value) ? null : fail('not equal');
    case 'ne': return got !== undefined && !same(got, a.value) ? null : fail('equal or missing');
    case 'gt': return typeof got === 'number' && got > Number(a.value) ? null : fail('not greater');
    case 'gte': return typeof got === 'number' && got >= Number(a.value) ? null : fail('not greater or equal');
    case 'lt': return typeof got === 'number' && got < Number(a.value) ? null : fail('not less');
    case 'length': return Array.isArray(got) && got.length === Number(a.value) ? null : fail('wrong length');
    case 'exists': return got !== undefined && got !== null ? null : fail('missing');
    case 'absent': return got === undefined || got === null ? null : fail('present');
    case 'empty': return Array.isArray(got) && got.length === 0 ? null : fail('not an empty array');
    case 'nonempty': return Array.isArray(got) && got.length > 0 ? null : fail('not a non-empty array');
    case 'includes': return Array.isArray(got) && got.some(x => same(x, a.value)) ? null : fail('value not in array');
    case 'excludes': return Array.isArray(got) && !got.some(x => same(x, a.value)) ? null : fail(Array.isArray(got) ? 'value in array' : 'not an array');
    case 'some_match': {
      if (!Array.isArray(got)) return fail('not an array');
      const re = new RegExp(String(a.value));
      return got.some(x => typeof x === 'string' && re.test(x)) ? null : fail('no value matches');
    }
    case 'all_match': {
      // Never vacuous: an empty or missing array fails.
      if (!Array.isArray(got) || got.length === 0) return fail('no values to match');
      const re = new RegExp(String(a.value));
      const bad = got.filter(x => typeof x !== 'string' || !re.test(x));
      return bad.length === 0 ? null : fail(`${bad.length} value(s) do not match`);
    }
    default:
      // Fail closed: an op the engine does not know is never a pass.
      return fail(`unknown op ${JSON.stringify((a as { op: unknown }).op)}`);
  }
}

/** Problems with one expectation: unknown keys or ops, missing operands, or nothing to check. */
export function validateExpect(e: unknown, where: string): string[] {
  const out: string[] = [];
  if (!e || typeof e !== 'object' || Array.isArray(e)) return [`${where}: expect must be an object`];
  const x = e as Record<string, unknown>;
  const keys = Object.keys(x);
  if (keys.length === 0) out.push(`${where}: expect is empty`);
  for (const k of keys) if (!(EXPECT_KEYS as readonly string[]).includes(k)) out.push(`${where}: unknown expect key ${JSON.stringify(k)}`);
  if (x.exit !== undefined && x.exit !== 'zero' && x.exit !== 'nonzero') out.push(`${where}: exit must be zero or nonzero`);
  for (const k of ['stdout_includes', 'stdout_excludes', 'stderr_excludes', 'output_includes', 'output_excludes']) {
    if (x[k] === undefined) continue;
    if (!Array.isArray(x[k]) || (x[k] as unknown[]).length === 0 || (x[k] as unknown[]).some(v => typeof v !== 'string' || v === '')) out.push(`${where}: ${k} must be a non-empty list of non-empty strings`);
  }
  if (x.json !== undefined) {
    if (!Array.isArray(x.json) || x.json.length === 0) out.push(`${where}: json must be a non-empty list`);
    else for (const a of x.json as Record<string, unknown>[]) {
      if (typeof a?.path !== 'string') out.push(`${where}: json assertion needs a path`);
      if (!(JSON_OPS as readonly string[]).includes(String(a?.op))) out.push(`${where}: unknown json op ${JSON.stringify(a?.op)}`);
      else if (OPS_WITH_VALUE.has(String(a.op)) !== ('value' in a)) out.push(`${where}: json op ${a.op} ${OPS_WITH_VALUE.has(String(a.op)) ? 'needs' : 'takes no'} value`);
    }
  }
  if (x.lines !== undefined) {
    if (!Array.isArray(x.lines) || x.lines.length === 0) out.push(`${where}: lines must be a non-empty list`);
    else for (const l of x.lines as Record<string, unknown>[]) {
      if (typeof l?.prefix !== 'string' || l.prefix === '') out.push(`${where}: a lines rule needs a prefix`);
      for (const k of Object.keys(l ?? {})) if (!['prefix', 'includes', 'excludes'].includes(k)) out.push(`${where}: unknown lines key ${JSON.stringify(k)}`);
    }
  }
  if (x.datastore_absent !== undefined && typeof x.datastore_absent !== 'string') out.push(`${where}: datastore_absent names a brain`);
  return out;
}

/** A line that opens a JSON document, as opposed to a `[gbrain] ...` style notice. */
const JSON_START = /^(\{|\[\s*$|\[\s*[\[{"\d\-\]]|\[\s*(true|false|null)\b)/;

/**
 * Parse stdout as JSON. Leading notice lines are skipped up to the first line
 * that opens a JSON document; that document is then parsed from there to the
 * end, or to its last closing line when notices follow it. A document that
 * fails to parse is a failure: the parser never looks for JSON inside it.
 */
export function parseJsonOutput(stdout: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = stdout.trim();
  try { return { ok: true, value: JSON.parse(trimmed) }; } catch { /* fall through */ }
  const lines = trimmed.split('\n');
  const start = lines.findIndex(l => JSON_START.test(l));
  if (start < 0) return { ok: false };
  let end = lines.length;
  while (end > start + 1 && !/^[}\]]/.test(lines[end - 1])) end--;
  for (const stop of new Set([lines.length, end])) {
    try { return { ok: true, value: JSON.parse(lines.slice(start, stop).join('\n')) }; } catch { /* next stop */ }
  }
  return { ok: false };
}

/** Compare one CLI result to an expectation. Returns every failed condition. */
export function evaluateExpect(expect: Cat9Expect, r: ExecResult, ctx: { datastoreExists?: (brain: string) => boolean } = {}): string[] {
  const reasons: string[] = [];
  if (expect.exit === 'zero' && r.exit !== 0) reasons.push(`exit ${r.exit}, expected 0`);
  if (expect.exit === 'nonzero' && r.exit === 0) reasons.push('exit 0, expected non-zero');
  const output = `${r.stdout}\n${r.stderr}`;
  for (const s of expect.stdout_includes ?? []) if (!r.stdout.includes(s)) reasons.push(`stdout lacks ${JSON.stringify(s)}`);
  for (const s of expect.stdout_excludes ?? []) if (r.stdout.includes(s)) reasons.push(`stdout has ${JSON.stringify(s)}`);
  for (const s of expect.stderr_excludes ?? []) if (r.stderr.includes(s)) reasons.push(`stderr has ${JSON.stringify(s)}`);
  for (const s of expect.output_includes ?? []) if (!output.includes(s)) reasons.push(`output lacks ${JSON.stringify(s)}`);
  for (const s of expect.output_excludes ?? []) if (output.includes(s)) reasons.push(`output has ${JSON.stringify(s)}`);
  for (const rule of expect.lines ?? []) {
    const picked = output.split('\n').filter(l => l.startsWith(rule.prefix));
    if (picked.length === 0) { reasons.push(`no line starts with ${JSON.stringify(rule.prefix)}`); continue; }
    for (const s of rule.includes ?? []) if (!picked.some(l => l.includes(s))) reasons.push(`no ${JSON.stringify(rule.prefix)} line has ${JSON.stringify(s)}`);
    for (const s of rule.excludes ?? []) if (picked.some(l => l.includes(s))) reasons.push(`a ${JSON.stringify(rule.prefix)} line has ${JSON.stringify(s)}`);
  }
  if (expect.json && expect.json.length > 0) {
    const parsed = parseJsonOutput(r.stdout);
    if (!parsed.ok) reasons.push('stdout is not JSON');
    else for (const a of expect.json) { const why = checkJsonAssertion(parsed.value, a); if (why) reasons.push(why); }
  }
  if (expect.datastore_absent !== undefined) {
    if (!ctx.datastoreExists) reasons.push('datastore check needs a brain context');
    else if (ctx.datastoreExists(expect.datastore_absent)) reasons.push(`brain ${expect.datastore_absent} datastore exists again after the call`);
  }
  return reasons;
}

/** The verdict for a check that ran. */
export function classify(reasons: string[], knownFailure: Cat9Check['known_failure']): Cat9CheckStatus {
  if (reasons.length === 0) return knownFailure ? 'unexpected_pass' : 'pass';
  return knownFailure ? 'expected_fail' : 'fail';
}

/** substitute() over every string inside a JSON-shaped value. */
export function substituteDeep<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === 'string') return substitute(value, vars) as T;
  if (Array.isArray(value)) return value.map(v => substituteDeep(v, vars)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, vars)])) as T;
  return value;
}

/** Replace `{name}` placeholders; an unknown name is an error, never left in place. */
export function substitute(text: string, vars: Record<string, string>): string {
  // A name starts with a letter or underscore, so regex quantifiers such as \d{4} pass through.
  return text.replace(/\{([A-Za-z_][A-Za-z0-9_:]*)\}/g, (_, name: string) => {
    if (!(name in vars)) throw new Error(`unknown placeholder {${name}}`);
    return vars[name];
  });
}

function isRun(s: Cat9SetupStep): s is Cat9RunStep { return Array.isArray((s as Cat9RunStep).run); }

/** Problems with a scenario's setup and checks. Empty when the shape is valid. */
export function validateChecks(s: Cat9CheckedScenario): string[] {
  const out: string[] = [];
  const known = new Set<string>(CAT9_REQUIREMENTS);
  const reqs = (where: string, r: unknown) => {
    if (r === undefined) return;
    if (!Array.isArray(r) || r.some(x => !known.has(String(x)))) out.push(`${s.id} ${where}: requires must list only ${CAT9_REQUIREMENTS.join(', ')}`);
  };
  reqs('scenario', s.requires);
  (s.setup ?? []).forEach((step, i) => {
    const kinds = SETUP_KINDS.filter(k => k in (step as object));
    if (kinds.length !== 1) out.push(`${s.id} setup[${i}]: needs exactly one of ${SETUP_KINDS.join(', ')}`);
    if ('read_json' in step && (!step.capture || Object.keys(step.capture).length === 0)) out.push(`${s.id} setup[${i}]: read_json needs a capture`);
    if (isRun(step)) {
      if (step.run.length === 0 || step.run.some(a => typeof a !== 'string')) out.push(`${s.id} setup[${i}]: run must be a non-empty string array`);
      if (step.run[0] === 'gbrain') out.push(`${s.id} setup[${i}]: run omits the leading gbrain`);
      reqs(`setup[${i}]`, step.requires);
    }
    if ('manual' in step) {
      if (!Array.isArray(step.requires) || step.requires.length === 0) out.push(`${s.id} setup[${i}]: a manual step must say what it requires`);
      else reqs(`setup[${i}]`, step.requires);
    }
  });
  const ids = new Set<string>();
  for (const c of s.checks ?? []) {
    if (!c.id || ids.has(c.id)) out.push(`${s.id}: check id ${JSON.stringify(c.id)} missing or repeated`);
    ids.add(c.id);
    if (!c.description) out.push(`${s.id}/${c.id}: description missing`);
    if (c.run === undefined) {
      if (!c.not_mechanized) out.push(`${s.id}/${c.id}: a check without run must say why in not_mechanized`);
      if (!c.requires || c.requires.length === 0) out.push(`${s.id}/${c.id}: a check without run must list what it requires`);
      if (c.expect !== undefined) out.push(`${s.id}/${c.id}: a check without run has no expect`);
    } else {
      if (!Array.isArray(c.run) || c.run.length === 0 || c.run.some(a => typeof a !== 'string')) out.push(`${s.id}/${c.id}: run must be a non-empty string array`);
      else if (c.run[0] === 'gbrain') out.push(`${s.id}/${c.id}: run omits the leading gbrain`);
      out.push(...validateExpect(c.expect, `${s.id}/${c.id}`));
    }
    if (c.known_failure && (!c.known_failure.finding || !c.known_failure.note)) out.push(`${s.id}/${c.id}: known_failure needs finding and note`);
    if ('allow_fail' in c) out.push(`${s.id}/${c.id}: allow_fail is for setup steps only`);
    reqs(c.id, c.requires);
  }
  return out;
}

// ─── Running ──────────────────────────────────────────────────────────

/** A copy of the environment with every provider key removed and GBRAIN_HOME set. */
export function hermeticChildEnv(home: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const listed = new Set<string>(HERMETIC_STRIPPED_KEYS);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || listed.has(k) || HERMETIC_KEY_PATTERN.test(k) || k.startsWith('GBRAIN_')) continue;
    out[k] = v;
  }
  out.GBRAIN_HOME = home;
  return out;
}

/**
 * Run `bun <gbrainRoot>/src/cli.ts <argv>` in a hermetic child process. `extraEnv` is added after the strip (the Rust
 * engine's addon path and multi-user switch, which start with GBRAIN_ and are otherwise removed).
 */
export function cliExec(gbrainRoot: string, timeoutMs = 120_000, extraEnv: Record<string, string> = {}): GbrainExec {
  const cli = join(gbrainRoot, 'src/cli.ts');
  return (argv, { home, cwd, stdin }) => {
    const p = Bun.spawnSync([process.execPath, cli, ...argv], {
      cwd, env: { ...hermeticChildEnv(home), ...extraEnv }, stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs,
    });
    return { exit: p.exitCode ?? -1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  };
}

/** The engine a scenario's brains use. PGLite is the free default; Postgres and Rust follow GBRAIN_EVAL_ENGINE. */
export type Cat9BrainEngine = 'pglite' | 'postgres' | 'rust';

/**
 * How a scenario creates each brain and removes what it made. `datastore` names the brain's on-disk store when the
 * engine keeps one in the brain's home (PGLite only), for `remove_datastore` and `datastore_absent`.
 */
export interface Cat9BrainInit {
  engine: Cat9BrainEngine;
  init(exec: GbrainExec, home: string, root: string): ExecResult;
  datastore?(home: string): string;
  cleanup?(): void;
}

export const pgliteBrainInit = (): Cat9BrainInit => ({
  engine: 'pglite',
  init: (exec, home, root) => exec(['init', '--pglite'], { home, cwd: root }),
  datastore: home => join(home, '.gbrain', 'brain.pglite'),
});

/** Run SQL statements against `url` in a synchronous Bun child (scenario setup is synchronous). */
function adminSqlSync(url: string, statements: string[]): void {
  const script = 'const s = new Bun.SQL(process.env.CAT9_PG_ADMIN_URL); try { for (const q of JSON.parse(process.env.CAT9_PG_SQL)) await s.unsafe(q); } finally { await s.close(); }';
  const p = Bun.spawnSync([process.execPath, '-e', script], {
    env: { PATH: process.env.PATH ?? '', CAT9_PG_ADMIN_URL: url, CAT9_PG_SQL: JSON.stringify(statements) }, stdout: 'pipe', stderr: 'pipe', timeout: 60_000,
  });
  if (p.exitCode !== 0) throw new Error(`Postgres admin statement failed: ${redactUrlPasswords(p.stderr.toString()).slice(0, 400)}`);
}

/** One scratch Postgres database per brain, created from `adminUrl` and dropped at cleanup; `gbrain init --url` sets it up. */
export function postgresBrainInit(adminUrl: string): Cat9BrainInit {
  const made: string[] = [];
  return {
    engine: 'postgres',
    init(exec, home, root) {
      const db = `cat9_${process.pid}_${randomUUID().slice(0, 8)}`;
      adminSqlSync(adminUrl, [`CREATE DATABASE ${db}`]);
      made.push(db);
      const url = new URL(adminUrl);
      url.pathname = `/${db}`;
      return exec(['init', '--url', url.toString(), '--non-interactive'], { home, cwd: root });
    },
    cleanup() {
      if (made.length > 0) adminSqlSync(adminUrl, made.splice(0).map(db => `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));
    },
  };
}

/**
 * A Rust store in the brain's home: gbrain init has no Rust flag, so the config is written first and
 * `init --migrate-only` brings the store up. The exec must carry the addon environment (cliExec's extraEnv).
 */
export const rustBrainInit = (): Cat9BrainInit => ({
  engine: 'rust',
  init(exec, home, root) {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const config = { engine: 'rust', database_path: join(home, '.gbrain', 'brain.rust'), embedding_disabled: true, schema_pack: 'gbrain-base-v2' };
    writeFileSync(join(home, '.gbrain', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
    return exec(['init', '--migrate-only', '--non-interactive'], { home, cwd: root });
  },
});

export interface ScenarioCheckOptions {
  exec: GbrainExec;
  /** How each brain is created; default PGLite. */
  brainInit?: Cat9BrainInit;
  /** The committed corpus directory; copied per scenario. */
  corpusDir: string;
  /** Requirements this run can meet. The free run meets none. */
  available?: ReadonlySet<Cat9Requirement>;
  /** Parent for temp dirs; default the OS temp dir. */
  tmpRoot?: string;
  /** Keep the temp dirs (debugging). */
  keep?: boolean;
  now?: () => Date;
}

function head(text: string, root: string): string {
  return redactUrlPasswords(text.split(root).join('<tmp>')).slice(0, 600);
}

/** gbrain refused the call because the engine lacks a capability (the Rust engine's executeRaw, for one): not a fail. */
const refusedByEngine = (text: string) => /engine_capability_missing/.test(text);
const notCovered = (engine: Cat9BrainEngine, detail: string) => {
  const flat = detail.replace(/\s+/g, ' ');
  const at = flat.indexOf('engine_capability_missing');
  const call = flat.match(/^setup\[\d+\] `[^`]*`/)?.[0];
  return `NOT COVERED (engine_not_supported_by_runner): the ${engine} engine refused${call ? ` ${call}` : ''}: ${flat.slice(Math.max(0, at), Math.max(0, at) + 300)}`;
};

/** Run one scenario's setup and checks on fresh brains. Scenarios without checks give no rows. */
export function runScenarioChecks(s: Cat9CheckedScenario, o: ScenarioCheckOptions): Cat9CheckRow[] {
  const checks = s.checks ?? [];
  if (checks.length === 0) return [];
  const available = o.available ?? new Set<Cat9Requirement>();
  const missing = (r?: Cat9Requirement[]) => (r ?? []).filter(x => !available.has(x));
  let root = '';
  // Every recorded string is masked: reasons quote observed values, which can hold temp paths.
  const mask = (t: string) => (root ? redactUrlPasswords(t.split(root).join('<tmp>')) : redactUrlPasswords(t));
  const row = (c: Cat9Check, status: Cat9CheckStatus, reasons: string[], extra: Partial<Cat9CheckRow> = {}): Cat9CheckRow => ({
    scenario_id: s.id, check_id: c.id, status, finding: c.known_failure?.finding ?? null, reasons: reasons.map(mask), exit_code: null, argv: null, ...extra,
  });

  // A scenario-level or setup-level requirement the run lacks: nothing runs.
  const setupMissing = [...missing(s.requires), ...(s.setup ?? []).flatMap(st => ('requires' in st ? missing(st.requires) : []))];
  if (setupMissing.length > 0) {
    const why = [...new Set(setupMissing)].map(r => `setup not run: ${REQUIREMENT_REASONS[r]}`);
    return checks.map(c => row(c, 'not_run', why));
  }

  root = mkdtempSync(join(o.tmpRoot ?? tmpdir(), `cat9-${s.id.replace(/[^A-Za-z0-9_-]/g, '_')}-`));
  const corpus = join(root, 'corpus');
  cpSync(o.corpusDir, corpus, { recursive: true });
  const vars: Record<string, string> = { corpus };
  const brains = new Map<string, string>();
  const homeOf = (name: string) => join(root, `home-${name}`);
  const init = o.brainInit ?? pgliteBrainInit();
  const datastoreOf = (name: string) => {
    if (!init.datastore) throw new Error(`the ${init.engine} engine keeps no datastore in the brain home, so remove_datastore and datastore_absent apply to PGLite only`);
    return init.datastore(homeOf(name));
  };
  const finish = () => {
    try { init.cleanup?.(); } catch { /* a scratch database left behind is not a check result */ }
    if (!o.keep) rmSync(root, { recursive: true, force: true });
  };
  const brain = (name = 'A'): string => {
    let home = brains.get(name);
    if (home) return home;
    home = homeOf(name);
    mkdirSync(home, { recursive: true });
    const r = init.init(o.exec, home, root);
    if (r.exit !== 0) throw new Error(`gbrain init (${init.engine}) for brain ${name} exited ${r.exit}: ${head(r.stderr || r.stdout, root)}`);
    brains.set(name, home);
    vars[`home:${name}`] = home;
    return home;
  };
  const call = (step: Pick<Cat9RunStep, 'run' | 'stdin' | 'brain'>) => {
    const home = brain(step.brain);
    const argv = step.run.map(a => substitute(a, vars));
    const stdin = step.stdin === undefined ? undefined : readFileSync(join(corpus, substitute(step.stdin, vars)), 'utf8');
    const r = o.exec(argv, { home, cwd: root, stdin });
    return { argv, r };
  };
  const capture = (step: Pick<Cat9RunStep, 'capture'>, stdout: string): string[] => {
    const errs: string[] = [];
    if (!step.capture) return errs;
    const parsed = parseJsonOutput(stdout);
    for (const [name, path] of Object.entries(step.capture)) {
      const v = parsed.ok ? jsonPath(parsed.value, path) : undefined;
      if (v === undefined || v === null || typeof v === 'object') errs.push(`capture ${name} from ${path} found no scalar value`);
      else vars[name] = String(v);
    }
    return errs;
  };

  const rows: Cat9CheckRow[] = [];
  try {
    for (const [i, step] of (s.setup ?? []).entries()) {
      if ('capture_time' in step) { vars[step.capture_time] = (o.now ?? (() => new Date()))().toISOString(); continue; }
      if ('remove_datastore' in step) {
        brain(step.remove_datastore);
        const ds = datastoreOf(step.remove_datastore);
        if (!existsSync(ds)) throw new Error(`setup[${i}]: brain ${step.remove_datastore} has no datastore to remove`);
        renameSync(ds, join(root, `moved-${step.remove_datastore}.pglite`));
        continue;
      }
      if ('read_json' in step) {
        const file = substitute(step.read_json, vars);
        const errs = capture(step, existsSync(file) ? readFileSync(file, 'utf8') : '');
        if (errs.length > 0) throw new Error(`setup[${i}] read_json: ${errs.join('; ')}`);
        continue;
      }
      if (!isRun(step)) continue; // a manual step whose requirements are met is done by whoever provides them
      const { argv, r } = call(step);
      if (r.exit !== 0 && !step.allow_fail) throw new Error(`setup[${i}] \`gbrain ${argv.join(' ').split(root).join('<tmp>')}\` exited ${r.exit}: ${head(r.stderr || r.stdout, root)}`);
      const errs = capture(step, r.stdout);
      if (errs.length > 0) throw new Error(`setup[${i}]: ${errs.join('; ')}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finish();
    if (refusedByEngine(msg)) return checks.map(c => row(c, 'not_run', [notCovered(init.engine, msg.split(root).join('<tmp>'))]));
    return checks.map(c => row(c, 'error', [`harness: ${msg.split(root).join('<tmp>')}`]));
  }

  for (const c of checks) {
    const lack = missing(c.requires);
    if (lack.length > 0) { rows.push(row(c, 'not_run', lack.map(r => REQUIREMENT_REASONS[r]))); continue; }
    if (!c.run || !c.expect) { rows.push(row(c, 'not_run', [`not mechanized: ${c.not_mechanized ?? 'no run'}`])); continue; }
    try {
      const { argv, r } = call({ run: c.run, stdin: c.stdin, brain: c.brain });
      const reasons = evaluateExpect(substituteDeep(c.expect, vars), r, { datastoreExists: name => existsSync(datastoreOf(name)) });
      const errs = capture(c, r.stdout);
      if ((reasons.length > 0 || errs.length > 0) && refusedByEngine(`${r.stderr}\n${r.stdout}`)) {
        rows.push(row(c, 'not_run', [notCovered(init.engine, head(r.stderr || r.stdout, root))], { exit_code: r.exit, argv: argv.map(a => a.split(root).join('<tmp>')) }));
        continue;
      }
      rows.push(row(c, classify([...reasons, ...errs], c.known_failure), [...reasons, ...errs], {
        exit_code: r.exit, argv: argv.map(a => a.split(root).join('<tmp>')), stdout_head: head(r.stdout, root), stderr_head: head(r.stderr, root),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rows.push(row(c, 'error', [`harness: ${msg.split(root).join('<tmp>')}`]));
    }
  }
  finish();
  return rows;
}

export interface Cat9ChecksSummary {
  checks: number;
  by_status: Record<Cat9CheckStatus, number>;
  scenarios_with_checks: number;
}

export function summarizeChecks(rows: Cat9CheckRow[]): Cat9ChecksSummary {
  const by_status: Record<Cat9CheckStatus, number> = { pass: 0, fail: 0, expected_fail: 0, unexpected_pass: 0, not_run: 0, error: 0 };
  for (const r of rows) by_status[r.status]++;
  return { checks: rows.length, by_status, scenarios_with_checks: new Set(rows.map(r => r.scenario_id)).size };
}

/** The scenario-level verdict: the worst check status, in this order. */
export function scenarioStatus(rows: Cat9CheckRow[]): Cat9CheckStatus | 'no_checks' {
  if (rows.length === 0) return 'no_checks';
  const order: Cat9CheckStatus[] = ['error', 'fail', 'unexpected_pass', 'expected_fail', 'pass', 'not_run'];
  for (const s of order) if (rows.some(r => r.status === s)) return s;
  return 'not_run';
}

/** Resolve a path relative to a catalog file. */
export function catalogRelative(catalogPath: string, p: string): string {
  return resolve(dirname(catalogPath), p);
}

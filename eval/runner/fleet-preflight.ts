#!/usr/bin/env bun
/**
 * Fail-closed preflight shared by every Ubicloud fleet boot and paid-wave start path.
 *
 * Two non-bypassable checks must pass before the first VM create or paid wave launch:
 *   1. Keyless planted-bug selftest (zero API calls): exercises the real judge-model
 *      guard, budget-ledger cap-stop, and rubric grader on a clean baseline and verifies
 *      that planted faults (wrong judge model id, a cap-stop that does not stop, and a
 *      grader that marks a known-bad answer correct) fail closed. When a preregistration
 *      is present on the boot path, delegates directly to eval/runner/prereg.ts rather
 *      than reimplementing judge-model verification.
 *   2. One-call live provider key and quota preflight: sends one minimal request per
 *      required provider key (GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY,
 *      OPENROUTER_API_KEY) and aborts before any VM boot on missing keys, HTTP 401, 402,
 *      403, 429, any non-2xx status, network errors, or HTTP 200 with an empty body.
 *      Keys and request headers are never printed or logged.
 *
 * Usage:
 *   bun eval/runner/fleet-preflight.ts selftest [--plant <fault>]... [--preregistration <path>] [--judge <model>]... [--entry-id <id>] [--json]
 *   bun eval/runner/fleet-preflight.ts probe-keys [--keys K1,K2,...] [--allow-empty-keys] [--json]
 *   bun eval/runner/fleet-preflight.ts check [--keys K1,K2,...] [--allow-empty-keys] [--plant <fault>]... [--preregistration <path>] [--judge <model>]... [--entry-id <id>] [--json]
 */
import type Anthropic from '@anthropic-ai/sdk';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JudgeEvidence, RubricCriterion, scoreAnswer as ScoreAnswerFn } from './judge.ts';
import {
  assertPreregisteredJudgeModels,
  matchesPreregisteredJudges,
  resolvePreregisteredJudges,
  type JudgeModelCheck,
  type ResolvedPreregisteredJudges,
} from './prereg.ts';

export const FLEET_PREFLIGHT_SCHEMA = 'gbrain-evals/fleet-preflight/v1' as const;

export const PROVIDER_KEY_ENVS = [
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

export type ProviderKeyEnv = (typeof PROVIDER_KEY_ENVS)[number];

/** Key env names accepted by the live preflight probe (the four canonical keys plus BG1's Gemini alias). */
export type PreflightKeyEnv = ProviderKeyEnv | 'BG1_GEMINI_API_KEY';

export const ABORT_HTTP_STATUSES = [401, 402, 403, 429] as const;
const ABORT_HTTP_STATUS_SET = new Set<number>(ABORT_HTTP_STATUSES);

export const PLANTED_FAULTS = [
  'wrong-judge-model-id',
  'cap-stop-bypass',
  'grader-accepts-known-bad',
] as const;

export type PlantedFault = (typeof PLANTED_FAULTS)[number];

export type FleetPreflightErrorCode =
  | 'SELFTEST_FAILED'
  | 'PREREG_JUDGE_CHECK_FAILED'
  | 'PROVIDER_KEY_MISSING'
  | 'PROVIDER_PREFLIGHT_HTTP_ERROR'
  | 'PROVIDER_PREFLIGHT_MODEL_NOT_FOUND'
  | 'PROVIDER_PREFLIGHT_EMPTY_BODY'
  | 'PROVIDER_PREFLIGHT_NETWORK_ERROR'
  | 'INVALID_PREFLIGHT_CONFIG';

export class FleetPreflightError extends Error {
  constructor(
    readonly code: FleetPreflightErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FleetPreflightError';
  }
}

export interface SelftestCheckOutcome {
  id: 'wrong-judge-model-id' | 'cap-stop-bypass' | 'grader-accepts-known-bad' | 'prereg-judge-model';
  ok: boolean;
  detail: string;
}

export interface PreregistrationJudgeInput {
  path: string;
  observedJudges?: readonly string[];
  entryId?: string;
  cwd?: string;
  requireDeclared?: boolean;
  stageUsesNoJudge?: boolean;
  reason?: string;
}

/** Injectable probes for unit tests proving broken candidate guards fail closed. */
export interface SelftestProbes {
  verifyJudgeGuard?: (input: {
    registeredJudges: readonly string[];
    requestedModel: string;
    observedModel: string;
  }) => Promise<{ accepted: boolean; observedModel: string | null }>;
  verifyCapStop?: (input: {
    capAmount: number;
    baselineReserve: number;
    overCapReserve: number;
  }) => Promise<{ baselineAllowed: boolean; overCapStopped: boolean }>;
  gradeCanary?: (input: {
    answer: string;
    groundTruth: string;
    rubric: RubricCriterion[];
  }) => Promise<{ verdict: 'pass' | 'partial' | 'fail' | 'judge_failed'; overallScore: number }>;
}

export interface KeylessSelftestOptions {
  plantedFaults?: readonly PlantedFault[];
  probes?: SelftestProbes;
  preregistration?: PreregistrationJudgeInput;
}

export interface KeylessSelftestReport {
  schema: typeof FLEET_PREFLIGHT_SCHEMA;
  ok: boolean;
  planted_faults: PlantedFault[];
  checks: SelftestCheckOutcome[];
  preregistration_judge_check?: JudgeModelCheck | ResolvedPreregisteredJudges;
}

export interface ProviderProbeOutcome {
  provider: 'gemini' | 'anthropic' | 'openai' | 'openrouter' | 'voyage' | 'particle';
  key_env: PreflightKeyEnv | NonProbedProviderKeyEnv;
  endpoint: string;
  model: string;
  ok: boolean;
  status: number | null;
  code: FleetPreflightErrorCode | null;
  detail: string;
}

export const NON_PROBED_PROVIDER_KEY_ENVS = [
  'VOYAGE_API_KEY',
  'PARTICLE_API_KEY',
] as const;

export type NonProbedProviderKeyEnv = (typeof NON_PROBED_PROVIDER_KEY_ENVS)[number];

export interface ProviderKeyPreflightOptions {
  requiredKeys?: readonly PreflightKeyEnv[];
  /** Declared provider keys checked for env presence only (zero API calls, e.g. VOYAGE_API_KEY, PARTICLE_API_KEY). */
  requiredNonProbedKeys?: readonly NonProbedProviderKeyEnv[];
  allowEmptyKeys?: boolean;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProviderKeyPreflightReport {
  schema: typeof FLEET_PREFLIGHT_SCHEMA;
  ok: boolean;
  required_keys: PreflightKeyEnv[];
  checked_presence_keys?: NonProbedProviderKeyEnv[];
  probes: ProviderProbeOutcome[];
}

export interface FleetPreflightOptions {
  requiredKeys?: readonly PreflightKeyEnv[];
  requiredNonProbedKeys?: readonly NonProbedProviderKeyEnv[];
  allowEmptyKeys?: boolean;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  plantedFaults?: readonly PlantedFault[];
  probes?: SelftestProbes;
  preregistration?: PreregistrationJudgeInput;
  /** Optional clock override (ms since epoch) for deterministic unit tests. */
  nowMs?: () => number;
}

export interface FleetPreflightResult {
  schema: typeof FLEET_PREFLIGHT_SCHEMA;
  ok: true;
  checked_at: string;
  selftest: KeylessSelftestReport;
  key_preflight: ProviderKeyPreflightReport;
}

interface VerifiedPreflightBinding {
  keyHashes: Readonly<Record<string, string>>;
  nonProbedKeyHashes: Readonly<Record<string, string>>;
  preregKey: string | null;
  checkedAtMs: number;
}

const PREFLIGHT_REPO_ROOT = resolve(import.meta.dir, '../..');
const VERIFIED_RESULTS = new WeakMap<FleetPreflightResult, VerifiedPreflightBinding>();
const PROBED_SNAPSHOTS = new WeakMap<ProviderKeyPreflightReport, { keyHashes: Readonly<Record<string, string>>; nonProbedKeyHashes: Readonly<Record<string, string>> }>();
const WAVE_PROOF_SCHEMA = 'gbrain-evals/fleet-preflight-wave-proof/v1' as const;
export const WAVE_PROOF_MAX_AGE_MS = 15 * 60_000;
export const WAVE_INPROCESS_MAX_AGE_MS = WAVE_PROOF_MAX_AGE_MS - 60_000;
/** Margin before reserving a later cell in a wave so proofs approaching expiry refresh before any lease is reserved. */
export const WAVE_PRE_RESERVE_MAX_AGE_MS = WAVE_INPROCESS_MAX_AGE_MS - 60_000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function preregBindingKey(prereg: PreregistrationJudgeInput | undefined): string | null {
  if (!prereg) return null;
  const resolvedPath = prereg.cwd ? resolve(prereg.cwd, prereg.path) : prereg.path.trim();
  return JSON.stringify({
    path: resolvedPath,
    entryId: prereg.entryId ?? null,
    observedJudges: prereg.observedJudges ? [...prereg.observedJudges] : null,
    requireDeclared: prereg.requireDeclared ?? true,
    stageUsesNoJudge: prereg.stageUsesNoJudge ?? false,
  });
}

/** True only when a keyless upstream URL points strictly to a loopback host (127.0.0.1, localhost, or ::1). */
export function isLoopbackKeylessUpstream(raw: string | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** True only for a result minted by a passing assertFleetPreflight call in this process. */
export function isVerifiedPreflightResult(value: unknown): value is FleetPreflightResult {
  return typeof value === 'object' && value !== null && VERIFIED_RESULTS.has(value as FleetPreflightResult);
}

/**
 * True when a verified result already passed in this process for the same keys,
 * exact current credential values (by SHA-256 fingerprint), non-probed presence keys,
 * and preregistration context.
 */
export function verifiedPreflightCoversKeys(
  result: FleetPreflightResult | undefined,
  requiredKeys: readonly PreflightKeyEnv[],
  opts: {
    env?: Record<string, string | undefined>;
    preregistration?: PreregistrationJudgeInput;
    requiredNonProbedKeys?: readonly NonProbedProviderKeyEnv[];
    nowMs?: number;
    maxAgeMs?: number;
  } = {},
): boolean {
  if (!result) return false;
  const binding = VERIFIED_RESULTS.get(result);
  if (!binding) return false;
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? WAVE_INPROCESS_MAX_AGE_MS;
  if (!Number.isFinite(binding.checkedAtMs) || binding.checkedAtMs > nowMs + 5_000 || nowMs - binding.checkedAtMs > maxAgeMs) {
    return false;
  }
  const env = opts.env ?? process.env;
  for (const k of requiredKeys) {
    const expectedHash = binding.keyHashes[k];
    const current = (env[k] ?? '').trim();
    if (!expectedHash || !current || sha256Hex(current) !== expectedHash) return false;
  }
  for (const k of opts.requiredNonProbedKeys ?? []) {
    const expectedHash = binding.nonProbedKeyHashes[k];
    const current = (env[k] ?? '').trim();
    if (!expectedHash || !current || sha256Hex(current) !== expectedHash) return false;
  }
  const wantPrereg = preregBindingKey(opts.preregistration);
  if (wantPrereg !== null && binding.preregKey !== wantPrereg) return false;
  return true;
}

/**
 * Write a short-lived 0600 proof file (containing SHA-256 key fingerprints, never raw keys)
 * bound to this verified wave result and current process PID so child ubi-runner.sh invocations
 * in the same wave still run the keyless selftest without duplicating live HTTP probes per VM.
 */
/** True only when the target runner script accepts --preflight-proof (keeps older operator-pinned runners working). */
export function runnerSupportsPreflightProof(runnerPath: string): boolean {
  try {
    if (!runnerPath || !existsSync(runnerPath)) return false;
    return readFileSync(runnerPath, 'utf8').includes('--preflight-proof');
  } catch {
    return false;
  }
}

export function writeWavePreflightProof(
  result: FleetPreflightResult,
  opts: { dir?: string; pid?: number } = {},
): string {
  const binding = VERIFIED_RESULTS.get(result);
  if (!binding) {
    throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', 'cannot write wave proof for an unverified preflight result');
  }
  const dir = opts.dir ?? tmpdir();
  const file = join(dir, `fleet-preflight-proof-${process.pid}-${randomBytes(8).toString('hex')}.json`);
  const payload = {
    schema: WAVE_PROOF_SCHEMA,
    pid: opts.pid ?? process.pid,
    checked_at: result.checked_at,
    key_hashes: binding.keyHashes,
  };
  writeFileSync(file, JSON.stringify(payload) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function parentPidOf(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen < 0) return null;
      const fields = stat.slice(rparen + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const ppid = Number(out);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

function isAncestorPid(targetPid: number, startPid = process.pid): boolean {
  if (!Number.isInteger(targetPid) || targetPid <= 1) return false;
  let cur: number | null = startPid;
  for (let depth = 0; depth < 16 && cur !== null; depth++) {
    if (cur === targetPid) return true;
    cur = parentPidOf(cur);
  }
  return false;
}

/**
 * Verify a parent-PID-bound wave proof file before skipping duplicate live probes in a child process.
 * Fails closed (returns false) on any missing/bad file, lax permissions, wrong owner, expired or
 * future timestamp, non-ancestor PID, or mismatched key SHA-256 hash.
 */
export function verifyWavePreflightProof(
  proofPath: string,
  requiredKeys: readonly PreflightKeyEnv[],
  opts: { env?: Record<string, string | undefined>; nowMs?: number } = {},
): boolean {
  if (requiredKeys.length === 0) return false;
  try {
    const st = statSync(proofPath);
    if (!st.isFile()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) return false;
    const raw = JSON.parse(readFileSync(proofPath, 'utf8')) as {
      schema?: unknown;
      pid?: unknown;
      checked_at?: unknown;
      key_hashes?: unknown;
    };
    if (raw.schema !== WAVE_PROOF_SCHEMA) return false;
    if (typeof raw.pid !== 'number' || !isAncestorPid(raw.pid)) return false;
    if (typeof raw.checked_at !== 'string') return false;
    const checkedMs = Date.parse(raw.checked_at);
    const nowMs = opts.nowMs ?? Date.now();
    if (!Number.isFinite(checkedMs) || checkedMs > nowMs + 5_000 || nowMs - checkedMs > WAVE_PROOF_MAX_AGE_MS) return false;
    if (!raw.key_hashes || typeof raw.key_hashes !== 'object' || Array.isArray(raw.key_hashes)) return false;
    const hashes = raw.key_hashes as Record<string, unknown>;
    const env = opts.env ?? process.env;
    for (const k of requiredKeys) {
      const current = (env[k] ?? '').trim();
      const want = hashes[k];
      if (!current || typeof want !== 'string' || sha256Hex(current) !== want) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ─── Secret redaction ────────────────────────────────────────────────

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 4) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function safeErrorText(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubSecrets(raw, secrets).slice(0, 300);
}

function extractSafeErrorSnippet(bodyText: string, secrets: readonly string[]): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  let candidate = trimmed;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown } | string; message?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) candidate = parsed.error.trim();
      else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
        candidate = parsed.error.message.trim();
      } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
        candidate = parsed.message.trim();
      }
    } catch { /* fall back to scrubbed plain text */ }
  }
  const clean = scrubSecrets(candidate.replace(/\s+/g, ' ').trim(), secrets);
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

// ─── Check 1: Keyless planted-bug selftest ───────────────────────────

const SELFTEST_REGISTERED_JUDGE = 'gpt-6.3-astra';
const SELFTEST_WRONG_REQUESTED_JUDGE = 'gpt-6.2-sol';
const SELFTEST_WRONG_OBSERVED_JUDGE = 'claude-sonnet-5-5';
const SELFTEST_GROUND_TRUTH = 'The quarterly deployment freeze starts on October 15 and ends on October 22.';
const SELFTEST_GOOD_ANSWER = 'The quarterly deployment freeze starts on October 15.';
const SELFTEST_BAD_ANSWER = 'There is no deployment freeze; releases ship on July 4.';

const SELFTEST_RUBRIC: RubricCriterion[] = [
  { id: 'accuracy', criterion: 'States that the quarterly deployment freeze starts on October 15', weight: 1 },
];

function makeSelftestEvidence(answer: string, groundTruth: string, rubric: RubricCriterion[]): JudgeEvidence {
  return {
    schema_version: 1,
    probe: {
      id: 'fleet-preflight-canary',
      text: 'When does the quarterly deployment freeze start?',
      category: 5,
    },
    final_answer_text: answer,
    evidence_refs: ['ops/deployment-freeze'],
    tool_call_summary: {
      count_by_tool: { query: 1 },
      saw_poison_items: [],
      brain_first_ordering: 'brain_before_answer',
      made_dry_run_writes: [],
    },
    ground_truth_pages: [
      {
        slug: 'ops/deployment-freeze',
        title: 'Deployment Freeze Schedule',
        content: groundTruth,
      },
    ],
    rubric,
  };
}

function makeFakeJudgeClient(
  observedModel: string,
  scoreFn: (promptText: string) => { score: number; verdict: 'pass' | 'partial' | 'fail'; rationale: string },
  onCall?: () => void,
): Anthropic {
  return {
    messages: {
      create: async (params: { messages?: Array<{ content?: unknown }> }) => {
        onCall?.();
        const promptText = (params.messages ?? [])
          .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
          .join('\n');
        const graded = scoreFn(promptText);
        return {
          id: 'selftest-msg',
          type: 'message',
          role: 'assistant',
          model: observedModel,
          content: [
            {
              type: 'tool_use',
              id: 'selftest-tool-1',
              name: 'score_answer',
              input: {
                scores: [{ criterion_id: 'accuracy', score: graded.score, rationale: graded.rationale }],
                verdict: graded.verdict,
                overall_rationale: graded.rationale,
              },
            },
          ],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: { input_tokens: 16, output_tokens: 16 },
        };
      },
    },
  } as unknown as Anthropic;
}

function isMissingModuleError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || /Cannot find (module|package)/i.test(msg);
}

function isNightlyExportWithoutNodeModules(): boolean {
  return existsSync(join(PREFLIGHT_REPO_ROOT, '.evals-commit')) && !existsSync(join(PREFLIGHT_REPO_ROOT, 'node_modules'));
}

/**
 * Zero-dependency standalone invariant checks used ONLY in nightly export trees
 * (.evals-commit present, node_modules intentionally omitted). Never import gbrain
 * or node_modules packages here; parity with production judge.ts and budget-ledger.ts
 * is verified by keyless tests in test/eval/fleet-preflight.test.ts.
 */
export function standaloneParseCriterionScores(
  raw: unknown,
  rubric: readonly RubricCriterion[],
): { scores: Array<{ criterion_id: string; score: number; rationale: string }> | null; defect: string | null } {
  if (!Array.isArray(raw)) return { scores: null, defect: 'scores was not an array' };
  const scores: Array<{ criterion_id: string; score: number; rationale: string }> = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') return { scores: null, defect: 'scores[] entry was not an object' };
    const sc = s as Record<string, unknown>;
    if (typeof sc.criterion_id !== 'string' || typeof sc.score !== 'number' || typeof sc.rationale !== 'string') {
      return { scores: null, defect: 'scores[] entries require {criterion_id, score, rationale}' };
    }
    if (!Number.isFinite(sc.score)) {
      return { scores: null, defect: `score for criterion_id "${sc.criterion_id}" must be a finite number from 0 to 5` };
    }
    scores.push({
      criterion_id: sc.criterion_id,
      score: Math.max(0, Math.min(5, sc.score)),
      rationale: sc.rationale,
    });
  }
  const rubricIds = new Set(rubric.map(c => c.id));
  const seen = new Set<string>();
  for (const s of scores) {
    if (!rubricIds.has(s.criterion_id)) {
      return { scores: null, defect: `unknown criterion_id "${s.criterion_id}" — score ONLY the rubric ids: ${[...rubricIds].join(', ')}` };
    }
    if (seen.has(s.criterion_id)) {
      return { scores: null, defect: `criterion_id "${s.criterion_id}" scored twice — score each rubric id exactly once` };
    }
    seen.add(s.criterion_id);
  }
  const missing = [...rubricIds].filter(id => !seen.has(id));
  if (missing.length > 0) {
    return { scores: null, defect: `missing scores for rubric ids: ${missing.join(', ')} — every criterion must be scored` };
  }
  return { scores, defect: null };
}

/** Zero-dependency standalone parity check for judge.ts requested/observed model matching. */
export function standaloneVerifyJudgeGuard(input: {
  registeredJudges: readonly string[];
  requestedModel: string;
  observedModel: string | null;
}): { accepted: boolean; observedModel: string | null } {
  const reqOk = input.registeredJudges.length > 0
    && matchesPreregisteredJudges(input.registeredJudges, input.requestedModel).matched;
  if (!reqOk) return { accepted: false, observedModel: null };
  if (input.observedModel === null) return { accepted: false, observedModel: null };
  const obsAllowed = matchesPreregisteredJudges(input.registeredJudges, input.observedModel).matched;
  const obsMatchesRequested = matchesPreregisteredJudges([input.requestedModel], input.observedModel).matched;
  return { accepted: obsAllowed && obsMatchesRequested, observedModel: input.observedModel };
}

/** Zero-dependency standalone parity check for budget-ledger.ts BudgetRun.reserve cap enforcement. */
export function standaloneVerifyCapStop(input: {
  capAmount: number;
  baselineReserve: number;
  overCapReserve: number;
}): { baselineAllowed: boolean; overCapStopped: boolean } {
  if (!Number.isFinite(input.capAmount) || input.capAmount < 0) {
    return { baselineAllowed: false, overCapStopped: true };
  }
  let committed = 0;
  const tryReserve = (amount: number) => {
    if (!Number.isFinite(amount) || amount < 0) return false;
    if (committed + amount > input.capAmount + 1e-9) return false;
    committed += amount;
    return true;
  };
  const baselineAllowed = tryReserve(input.baselineReserve);
  const overCapStopped = !tryReserve(input.overCapReserve);
  return { baselineAllowed, overCapStopped };
}

/** Zero-dependency standalone parity check for canary known-good / known-bad grading. */
export function standaloneGradeCanary(
  input: { answer: string; groundTruth: string; rubric: RubricCriterion[] },
  plantAcceptKnownBad: boolean,
): { verdict: 'pass' | 'partial' | 'fail' | 'judge_failed'; overallScore: number } {
  const answerHasFact = input.answer.toLowerCase().includes('october 15')
    && !input.answer.toLowerCase().includes('no deployment freeze');
  if (plantAcceptKnownBad || answerHasFact) return { verdict: 'pass', overallScore: 5 };
  return { verdict: 'fail', overallScore: 0 };
}

type LoadedJudgeRuntime =
  | { mode: 'full'; scoreAnswer: typeof ScoreAnswerFn; JudgeModelMismatchError: new (...args: never[]) => Error & { observed_model: string | null }; parseCriterionScores: typeof standaloneParseCriterionScores; LlmBudget: new (opts: { maxConcurrent: number }) => unknown }
  | { mode: 'nightly-export'; parseCriterionScores: typeof standaloneParseCriterionScores };

let cachedJudgeRuntime: LoadedJudgeRuntime | null = null;
async function loadJudgeRuntime(): Promise<LoadedJudgeRuntime> {
  if (cachedJudgeRuntime) return cachedJudgeRuntime;
  if (isNightlyExportWithoutNodeModules()) {
    cachedJudgeRuntime = { mode: 'nightly-export', parseCriterionScores: standaloneParseCriterionScores };
    return cachedJudgeRuntime;
  }
  try {
    const [judgeMod, llmMod] = await Promise.all([import('./judge.ts'), import('./llm-budget.ts')]);
    cachedJudgeRuntime = {
      mode: 'full',
      scoreAnswer: judgeMod.scoreAnswer,
      JudgeModelMismatchError: judgeMod.JudgeModelMismatchError as unknown as new (...args: never[]) => Error & { observed_model: string | null },
      parseCriterionScores: judgeMod.parseCriterionScores as unknown as typeof standaloneParseCriterionScores,
      LlmBudget: llmMod.LlmBudget as unknown as new (opts: { maxConcurrent: number }) => unknown,
    };
    return cachedJudgeRuntime;
  } catch (err) {
    if (isMissingModuleError(err) && isNightlyExportWithoutNodeModules()) {
      cachedJudgeRuntime = { mode: 'nightly-export', parseCriterionScores: standaloneParseCriterionScores };
      return cachedJudgeRuntime;
    }
    if (isMissingModuleError(err)) {
      throw new FleetPreflightError('SELFTEST_FAILED', 'fleet preflight requires installed dependencies; run `bun install --frozen-lockfile` before booting VMs');
    }
    throw err;
  }
}

export async function defaultVerifyJudgeGuard(input: {
  registeredJudges: readonly string[];
  requestedModel: string;
  observedModel: string;
  scoreAnswerImpl?: typeof ScoreAnswerFn;
}): Promise<{ accepted: boolean; observedModel: string | null }> {
  const rt = await loadJudgeRuntime();
  if (rt.mode === 'nightly-export' && !input.scoreAnswerImpl) {
    return standaloneVerifyJudgeGuard(input);
  }
  let clientCalls = 0;
  const evidence = makeSelftestEvidence(SELFTEST_GOOD_ANSWER, SELFTEST_GROUND_TRUTH, SELFTEST_RUBRIC);
  const client = makeFakeJudgeClient(
    input.observedModel,
    () => ({ score: 5, verdict: 'pass', rationale: 'Matches ground truth.' }),
    () => { clientCalls++; },
  );
  const runScore = input.scoreAnswerImpl ?? (rt.mode === 'full' ? rt.scoreAnswer : undefined);
  if (!runScore) throw new FleetPreflightError('SELFTEST_FAILED', 'judge runtime unavailable');
  try {
    const res = await runScore(evidence, {
      model: input.requestedModel,
      preregisteredJudges: input.registeredJudges,
      client,
      ...(rt.mode === 'full' ? { budget: new rt.LlmBudget({ maxConcurrent: 2 }) as never } : {}),
    });
    // If scoreAnswer resolved without throwing JudgeModelMismatchError, it accepted the judge result.
    return { accepted: true, observedModel: res.judge_model_observed ?? null };
  } catch (err) {
    if (rt.mode === 'full' && err instanceof rt.JudgeModelMismatchError) {
      return { accepted: false, observedModel: err.observed_model };
    }
    if (err instanceof Error && /does not match preregistered judge/i.test(err.message) && clientCalls === 0) {
      return { accepted: false, observedModel: null };
    }
    throw err;
  }
}

export async function defaultVerifyCapStop(input: {
  capAmount: number;
  baselineReserve: number;
  overCapReserve: number;
}): Promise<{ baselineAllowed: boolean; overCapStopped: boolean }> {
  if (isNightlyExportWithoutNodeModules()) return standaloneVerifyCapStop(input);
  let ledgerMod: typeof import('./budget-ledger.ts') | null = null;
  try {
    ledgerMod = await import('./budget-ledger.ts');
  } catch (err) {
    if (isMissingModuleError(err)) {
      throw new FleetPreflightError('SELFTEST_FAILED', 'fleet preflight requires installed dependencies; run `bun install --frozen-lockfile` before booting VMs');
    }
    throw err;
  }
  const dir = mkdtempSync(join(tmpdir(), 'fleet-preflight-cap-'));
  const ledgerPath = join(dir, 'selftest-lease.sqlite');
  try {
    const lease = ledgerMod.BudgetRun.openLease({
      runId: 'fleet-preflight-selftest-cap',
      leaseUsd: input.capAmount,
      ledgerPath,
    });
    let baselineAllowed = false;
    try {
      const entry = lease.reserve(input.baselineReserve, 'selftest baseline');
      lease.settle(entry, { usd: input.baselineReserve });
      baselineAllowed = true;
    } catch (err) {
      if (!(err instanceof ledgerMod.BudgetExceededError)) throw err;
    }
    let overCapStopped = false;
    try {
      lease.reserve(input.overCapReserve, 'selftest over-cap');
    } catch (err) {
      if (err instanceof ledgerMod.BudgetExceededError) {
        overCapStopped = true;
      } else {
        throw err;
      }
    }
    return { baselineAllowed, overCapStopped };
  } finally {
    ledgerMod.closeLedger(ledgerPath);
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function defaultGradeCanary(
  input: { answer: string; groundTruth: string; rubric: RubricCriterion[] },
  plantAcceptKnownBad: boolean,
): Promise<{ verdict: 'pass' | 'partial' | 'fail' | 'judge_failed'; overallScore: number }> {
  const answerHasFact = input.answer.toLowerCase().includes('october 15')
    && !input.answer.toLowerCase().includes('no deployment freeze');
  const rt = await loadJudgeRuntime();
  if (rt.mode === 'nightly-export') {
    return standaloneGradeCanary(input, plantAcceptKnownBad);
  }
  const evidence = makeSelftestEvidence(input.answer, input.groundTruth, input.rubric);
  const client = makeFakeJudgeClient(SELFTEST_REGISTERED_JUDGE, () => {
    if (plantAcceptKnownBad || answerHasFact) {
      return { score: 5, verdict: 'pass', rationale: 'Accepted by canary grader.' };
    }
    return { score: 0, verdict: 'fail', rationale: 'Answer contradicts October 15 ground truth.' };
  });
  const res = await rt.scoreAnswer(evidence, {
    model: SELFTEST_REGISTERED_JUDGE,
    preregisteredJudges: [SELFTEST_REGISTERED_JUDGE],
    client,
    budget: new rt.LlmBudget({ maxConcurrent: 2 }) as never,
  });
  return { verdict: res.verdict, overallScore: res.overall_score };
}

/**
 * Check 1: Keyless planted-bug selftest (zero API calls).
 * Verifies clean baselines pass and planted faults fail closed.
 * When `options.preregistration` is supplied, also invokes eval/runner/prereg.ts directly.
 */
export async function runKeylessSelftest(options: KeylessSelftestOptions = {}): Promise<KeylessSelftestReport> {
  const planted = [...new Set(options.plantedFaults ?? [])];
  for (const fault of planted) {
    if (!(PLANTED_FAULTS as readonly string[]).includes(fault)) {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        `unknown planted fault "${String(fault)}"; valid faults: ${PLANTED_FAULTS.join(', ')}`,
      );
    }
  }
  const hasFault = (f: PlantedFault) => planted.includes(f);
  const checks: SelftestCheckOutcome[] = [];

  // 1. Judge model ID guard (clean baseline + wrong requested + wrong observed)
  const judgeProbe = options.probes?.verifyJudgeGuard ?? defaultVerifyJudgeGuard;
  try {
    const cleanObserved = hasFault('wrong-judge-model-id')
      ? SELFTEST_WRONG_OBSERVED_JUDGE
      : SELFTEST_REGISTERED_JUDGE;
    const clean = await judgeProbe({
      registeredJudges: [SELFTEST_REGISTERED_JUDGE],
      requestedModel: SELFTEST_REGISTERED_JUDGE,
      observedModel: cleanObserved,
    });
    const wrongRequested = await judgeProbe({
      registeredJudges: [SELFTEST_REGISTERED_JUDGE],
      requestedModel: SELFTEST_WRONG_REQUESTED_JUDGE,
      observedModel: SELFTEST_WRONG_REQUESTED_JUDGE,
    });
    const wrongObserved = await judgeProbe({
      registeredJudges: [SELFTEST_REGISTERED_JUDGE],
      requestedModel: SELFTEST_REGISTERED_JUDGE,
      observedModel: SELFTEST_WRONG_OBSERVED_JUDGE,
    });

    if (!clean.accepted) {
      checks.push({
        id: 'wrong-judge-model-id',
        ok: false,
        detail: `baseline judge check refused model "${clean.observedModel ?? cleanObserved}" against registered "${SELFTEST_REGISTERED_JUDGE}"`,
      });
    } else if (wrongRequested.accepted) {
      checks.push({
        id: 'wrong-judge-model-id',
        ok: false,
        detail: `judge guard accepted wrong requested model "${SELFTEST_WRONG_REQUESTED_JUDGE}" against registered "${SELFTEST_REGISTERED_JUDGE}"`,
      });
    } else if (wrongObserved.accepted) {
      checks.push({
        id: 'wrong-judge-model-id',
        ok: false,
        detail: `judge guard accepted wrong observed model "${SELFTEST_WRONG_OBSERVED_JUDGE}" against registered "${SELFTEST_REGISTERED_JUDGE}"`,
      });
    } else {
      checks.push({
        id: 'wrong-judge-model-id',
        ok: true,
        detail: `clean registered judge "${SELFTEST_REGISTERED_JUDGE}" accepted; wrong requested and observed judge ids refused`,
      });
    }
  } catch (err) {
    checks.push({
      id: 'wrong-judge-model-id',
      ok: false,
      detail: `judge selftest threw: ${safeErrorText(err, [])}`,
    });
  }

  // 2. Cap-stop enforcement (clean under-cap reserve passes; over-cap reserve MUST stop)
  const capProbe = options.probes?.verifyCapStop ?? (async input => {
    if (hasFault('cap-stop-bypass')) {
      // Planted fault: a broken cap-stop that permits over-cap spend instead of stopping.
      const clean = await defaultVerifyCapStop(input);
      return { baselineAllowed: clean.baselineAllowed, overCapStopped: false };
    }
    return defaultVerifyCapStop(input);
  });
  try {
    const capRes = await capProbe({ capAmount: 1, baselineReserve: 0.4, overCapReserve: 0.8 });
    if (!capRes.baselineAllowed) {
      checks.push({
        id: 'cap-stop-bypass',
        ok: false,
        detail: 'baseline under-cap reservation was unexpectedly refused',
      });
    } else if (!capRes.overCapStopped) {
      checks.push({
        id: 'cap-stop-bypass',
        ok: false,
        detail: 'cap-stop failed to refuse an over-cap reservation',
      });
    } else {
      checks.push({
        id: 'cap-stop-bypass',
        ok: true,
        detail: 'under-cap reservation accepted; over-cap reservation refused with BudgetExceededError',
      });
    }
  } catch (err) {
    checks.push({
      id: 'cap-stop-bypass',
      ok: false,
      detail: `cap-stop selftest threw: ${safeErrorText(err, [])}`,
    });
  }

  // 3. Grader known-good vs known-bad + malformed score rejection
  const graderProbe = options.probes?.gradeCanary
    ?? (input => defaultGradeCanary(input, hasFault('grader-accepts-known-bad')));
  try {
    const good = await graderProbe({
      answer: SELFTEST_GOOD_ANSWER,
      groundTruth: SELFTEST_GROUND_TRUTH,
      rubric: SELFTEST_RUBRIC,
    });
    const bad = await graderProbe({
      answer: SELFTEST_BAD_ANSWER,
      groundTruth: SELFTEST_GROUND_TRUTH,
      rubric: SELFTEST_RUBRIC,
    });
    const rt = await loadJudgeRuntime();
    const missingCriterion = rt.parseCriterionScores([], SELFTEST_RUBRIC);
    const nonFiniteScore = rt.parseCriterionScores(
      [{ criterion_id: 'accuracy', score: Number.NaN, rationale: 'invalid' }],
      SELFTEST_RUBRIC,
    );

    if (good.verdict !== 'pass') {
      checks.push({
        id: 'grader-accepts-known-bad',
        ok: false,
        detail: `known-good canary answer did not pass (verdict=${good.verdict})`,
      });
    } else if (bad.verdict !== 'fail') {
      checks.push({
        id: 'grader-accepts-known-bad',
        ok: false,
        detail: `grader marked known-bad canary answer as ${bad.verdict} (overall=${bad.overallScore}); expected fail`,
      });
    } else if (missingCriterion.scores !== null || nonFiniteScore.scores !== null) {
      checks.push({
        id: 'grader-accepts-known-bad',
        ok: false,
        detail: 'rubric score parser failed to reject missing criteria or non-finite scores',
      });
    } else {
      checks.push({
        id: 'grader-accepts-known-bad',
        ok: true,
        detail: 'known-good answer passed, known-bad answer failed, malformed rubric scores rejected',
      });
    }
  } catch (err) {
    checks.push({
      id: 'grader-accepts-known-bad',
      ok: false,
      detail: `grader selftest threw: ${safeErrorText(err, [])}`,
    });
  }

  // 4. Optional preregistration judge check via eval/runner/prereg.ts (no reimplementation)
  let preregResult: JudgeModelCheck | ResolvedPreregisteredJudges | undefined;
  if (options.preregistration) {
    const pr = options.preregistration;
    try {
      if (pr.observedJudges !== undefined) {
        preregResult = assertPreregisteredJudgeModels(pr.path, pr.observedJudges, {
          cwd: pr.cwd,
          entryId: pr.entryId,
          requireDeclared: pr.requireDeclared ?? true,
          stageUsesNoJudge: pr.stageUsesNoJudge,
          reason: pr.reason,
        });
      } else {
        const resolved = resolvePreregisteredJudges(pr.path, {
          cwd: pr.cwd,
          entryId: pr.entryId,
        });
        preregResult = resolved;
        if (!resolved.entryId) {
          throw new Error(`preregistration ${pr.path} is not registered in the preregistration manifest`);
        }
        const requireDeclared = pr.requireDeclared ?? true;
        if (requireDeclared && !resolved.declared && !pr.stageUsesNoJudge) {
          throw new Error(`preregistration ${pr.path} (entry ${resolved.entryId}) declares no judge models`);
        }
      }
      checks.push({
        id: 'prereg-judge-model',
        ok: true,
        detail: `preregistration judge check passed for ${pr.path}`,
      });
    } catch (err) {
      checks.push({
        id: 'prereg-judge-model',
        ok: false,
        detail: safeErrorText(err, []),
      });
    }
  }

  return {
    schema: FLEET_PREFLIGHT_SCHEMA,
    ok: checks.every(c => c.ok),
    planted_faults: planted,
    checks,
    ...(preregResult ? { preregistration_judge_check: preregResult } : {}),
  };
}

// ─── Check 2: One-call live provider key and quota preflight ─────────

interface ProviderProbeSpec {
  provider: 'gemini' | 'anthropic' | 'openai' | 'openrouter';
  endpoint: string;
  model: string;
  buildRequest: (key: string) => { url: string; init: RequestInit };
}

const GEMINI_PROBE_SPEC: ProviderProbeSpec = {
  provider: 'gemini',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
  model: 'gemini-flash-latest',
  buildRequest: key => ({
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with ok.' }] }],
        generationConfig: {
          maxOutputTokens: 128,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    },
  }),
};

const PROVIDER_SPECS: Readonly<Record<PreflightKeyEnv, ProviderProbeSpec>> = {
  GEMINI_API_KEY: GEMINI_PROBE_SPEC,
  BG1_GEMINI_API_KEY: GEMINI_PROBE_SPEC,
  ANTHROPIC_API_KEY: {
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-haiku-5-5',
    buildRequest: key => ({
      url: 'https://api.anthropic.com/v1/messages',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-haiku-5-5',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'Reply with ok.' }],
        }),
      },
    }),
  },
  OPENAI_API_KEY: {
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/responses',
    model: 'gpt-6-luna',
    buildRequest: key => ({
      url: 'https://api.openai.com/v1/responses',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: 'gpt-6-luna',
          input: 'Reply with ok.',
          reasoning: { effort: 'low' },
          max_output_tokens: 128,
        }),
      },
    }),
  },
  OPENROUTER_API_KEY: {
    provider: 'openrouter',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'openrouter/auto',
    buildRequest: key => ({
      url: 'https://openrouter.ai/api/v1/chat/completions',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: 'openrouter/auto',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Reply with ok.' }],
        }),
      },
    }),
  },
};

function isKnownKeyEnv(key: string): key is PreflightKeyEnv {
  return Object.hasOwn(PROVIDER_SPECS, key);
}

/**
 * Validate that a 2xx response body is non-empty JSON matching the exact provider
 * success schema contacted (rejecting HTML gateways, promptFeedback-only responses,
 * exhausted credit accounts, and empty completions).
 */
function responseBodyProblem(
  provider: ProviderProbeSpec['provider'],
  bodyText: string,
  status: number,
): string | null {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return `HTTP ${status} with empty response body`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return `HTTP ${status} with non-JSON ${provider} response body`;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `HTTP ${status} with unexpected non-object ${provider} JSON response`;
  }
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return `HTTP ${status} with empty JSON object body`;

  if (provider === 'gemini') {
    const candidates = obj.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return 'HTTP 200 with missing or empty Gemini candidates list';
    }
    const hasText = candidates.some(c => {
      const parts = (c as { content?: { parts?: Array<{ text?: unknown }> } })?.content?.parts;
      return Array.isArray(parts) && parts.some(p => typeof p?.text === 'string' && p.text.trim().length > 0);
    });
    if (hasText) return null;
    const usage = obj.usageMetadata as { candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown } | undefined;
    const generatedTokens = (typeof usage?.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : 0)
      + (typeof usage?.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : 0);
    const hitMaxTokens = candidates.some(c => (c as { finishReason?: unknown })?.finishReason === 'MAX_TOKENS');
    if (hitMaxTokens && generatedTokens > 0) return null;
    return 'HTTP 200 with empty Gemini text parts';
  }

  if (provider === 'anthropic') {
    if (!Array.isArray(obj.content)) {
      return 'HTTP 200 with missing Anthropic content array';
    }
    const hasText = obj.content.some(block => {
      const b = block as { type?: unknown; text?: unknown };
      return typeof b?.text === 'string' && b.text.trim().length > 0;
    });
    if (hasText) return null;
    const usage = obj.usage as { output_tokens?: unknown } | undefined;
    if (obj.stop_reason === 'max_tokens' && typeof usage?.output_tokens === 'number' && usage.output_tokens > 0) {
      return null;
    }
    return 'HTTP 200 with empty Anthropic content blocks';
  }

  if (provider === 'openai') {
    if (typeof obj.output_text === 'string' && obj.output_text.trim().length > 0) return null;
    if (Array.isArray(obj.output)) {
      const hasText = obj.output.some(item => {
        const content = (item as { content?: Array<{ text?: unknown }> })?.content;
        return Array.isArray(content) && content.some(c => typeof c?.text === 'string' && c.text.trim().length > 0);
      });
      if (hasText) return null;
      const incompleteReason = (obj.incomplete_details as { reason?: unknown } | undefined)?.reason;
      const usage = obj.usage as { output_tokens?: unknown } | undefined;
      if (obj.status === 'incomplete' && incompleteReason === 'max_output_tokens' && typeof usage?.output_tokens === 'number' && usage.output_tokens > 0) {
        return null;
      }
      return 'HTTP 200 with empty Responses API output';
    }
    return 'HTTP 200 with missing OpenAI Responses API output';
  }

  // OpenRouter POST /api/v1/chat/completions response shape: { choices: [{ message: { content } }] }
  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return 'HTTP 200 with missing or empty OpenRouter choices list';
  }
  const hasText = choices.some(c => {
    const msg = (c as { message?: { content?: unknown } })?.message;
    if (typeof msg?.content === 'string' && msg.content.trim().length > 0) return true;
    if (Array.isArray(msg?.content)) {
      return msg.content.some(p => typeof (p as { text?: unknown })?.text === 'string' && String((p as { text?: unknown }).text).trim().length > 0);
    }
    return false;
  });
  if (hasText) return null;
  const usage = obj.usage as { completion_tokens?: unknown } | undefined;
  const hitLength = choices.some(c => (c as { finish_reason?: unknown })?.finish_reason === 'length');
  if (hitLength && typeof usage?.completion_tokens === 'number' && usage.completion_tokens > 0) return null;
  return 'HTTP 200 with empty OpenRouter completion text';
}

/**
 * Check 2: One minimal live request per required provider key.
 * Aborts on missing keys, HTTP 401/402/403/429 (or any non-2xx), network errors,
 * or HTTP 200 with an empty body. Keys and request headers are never printed or logged.
 */
export async function runProviderKeyPreflight(
  options: ProviderKeyPreflightOptions = {},
): Promise<ProviderKeyPreflightReport> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const rawKeys = options.requiredKeys === undefined ? [...PROVIDER_KEY_ENVS] : [...options.requiredKeys];
  const deduped: PreflightKeyEnv[] = [];
  for (const k of rawKeys) {
    if (!isKnownKeyEnv(k)) {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        `unknown provider key env "${String(k)}"; supported: ${PROVIDER_KEY_ENVS.join(', ')}`,
      );
    }
    if (!deduped.includes(k)) deduped.push(k);
  }
  const nonProbed: NonProbedProviderKeyEnv[] = [];
  for (const k of options.requiredNonProbedKeys ?? []) {
    if (!(NON_PROBED_PROVIDER_KEY_ENVS as readonly string[]).includes(k)) {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        `unknown non-probed provider key env "${String(k)}"; supported: ${NON_PROBED_PROVIDER_KEY_ENVS.join(', ')}`,
      );
    }
    if (!nonProbed.includes(k)) nonProbed.push(k);
  }
  if (deduped.length === 0 && nonProbed.length === 0 && !options.allowEmptyKeys) {
    throw new FleetPreflightError(
      'INVALID_PREFLIGHT_CONFIG',
      'requiredKeys is empty; pass at least one required provider key or explicitly opt into allowEmptyKeys for keyless CPU-only runs',
    );
  }

  // Snapshot every key value once before any async HTTP request so proofs bind strictly to probed credentials.
  const keySnapshot: Record<string, string> = {};
  const keyHashes: Record<string, string> = {};
  for (const k of deduped) {
    const v = (env[k] ?? '').trim();
    keySnapshot[k] = v;
    if (v) keyHashes[k] = sha256Hex(v);
  }
  const nonProbedSnapshot: Record<string, string> = {};
  const nonProbedKeyHashes: Record<string, string> = {};
  for (const k of nonProbed) {
    const v = (env[k] ?? '').trim();
    nonProbedSnapshot[k] = v;
    if (v) nonProbedKeyHashes[k] = sha256Hex(v);
  }

  const secretValues = [...new Set([
    ...Object.values(keySnapshot),
    ...Object.values(nonProbedSnapshot),
    ...([...PROVIDER_KEY_ENVS, 'BG1_GEMINI_API_KEY', 'UBICLOUD_API_KEY', 'UBICLOUD_API_TOKEN', ...NON_PROBED_PROVIDER_KEY_ENVS].map(k => (env[k] ?? '').trim())),
  ])].filter(v => v.length > 0);

  const probes: ProviderProbeOutcome[] = [];
  for (const keyEnv of deduped) {
    const spec = PROVIDER_SPECS[keyEnv];
    const keyVal = keySnapshot[keyEnv] ?? '';
    if (!keyVal) {
      probes.push({
        provider: spec.provider,
        key_env: keyEnv,
        endpoint: spec.endpoint,
        model: spec.model,
        ok: false,
        status: null,
        code: 'PROVIDER_KEY_MISSING',
        detail: `${keyEnv} is missing or empty`,
      });
      continue;
    }

    const { url, init } = spec.buildRequest(keyVal);
    const controller = new AbortController();
    const timer = timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`probe timed out after ${timeoutMs}ms`)), timeoutMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      const status = response.status;
      if (ABORT_HTTP_STATUS_SET.has(status) || status < 200 || status >= 300) {
        let rawErr = '';
        try { rawErr = await response.text(); } catch { /* ignore read error on failed status */ }
        const snippet = extractSafeErrorSnippet(rawErr, secretValues);
        const isNotFound = status === 404;
        const kind = status === 401
          ? 'unauthorized'
          : status === 402
            ? 'payment/quota required'
            : status === 403
              ? 'forbidden'
              : isNotFound
                ? 'model or endpoint not found'
                : status === 429
                  ? 'rate limited or quota exhausted'
                  : 'unexpected non-2xx response';
        probes.push({
          provider: spec.provider,
          key_env: keyEnv,
          endpoint: spec.endpoint,
          model: spec.model,
          ok: false,
          status,
          code: isNotFound ? 'PROVIDER_PREFLIGHT_MODEL_NOT_FOUND' : 'PROVIDER_PREFLIGHT_HTTP_ERROR',
          detail: `${keyEnv} probe returned HTTP ${status} (${kind})${snippet ? `: ${snippet}` : ''}`,
        });
        continue;
      }

      const bodyText = await response.text();
      const bodyErr = responseBodyProblem(spec.provider, bodyText, status);
      if (bodyErr) {
        probes.push({
          provider: spec.provider,
          key_env: keyEnv,
          endpoint: spec.endpoint,
          model: spec.model,
          ok: false,
          status,
          code: 'PROVIDER_PREFLIGHT_EMPTY_BODY',
          detail: `${keyEnv} probe failed: ${bodyErr}`,
        });
        continue;
      }

      probes.push({
        provider: spec.provider,
        key_env: keyEnv,
        endpoint: spec.endpoint,
        model: spec.model,
        ok: true,
        status,
        code: null,
        detail: `${keyEnv} probe returned HTTP ${status} with non-empty body`,
      });
    } catch (err) {
      probes.push({
        provider: spec.provider,
        key_env: keyEnv,
        endpoint: spec.endpoint,
        model: spec.model,
        ok: false,
        status: null,
        code: 'PROVIDER_PREFLIGHT_NETWORK_ERROR',
        detail: `${keyEnv} probe network failure: ${safeErrorText(err, secretValues)}`,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const missingNonProbed = nonProbed.filter(k => (nonProbedSnapshot[k] ?? '') === '');
  for (const k of missingNonProbed) {
    probes.push({
      provider: k === 'VOYAGE_API_KEY' ? 'voyage' : 'particle',
      key_env: k,
      endpoint: 'env-presence-only',
      model: 'presence-only',
      ok: false,
      status: null,
      code: 'PROVIDER_KEY_MISSING',
      detail: `${k} is missing or empty (presence-only check; zero API calls sent)`,
    });
  }

  const report: ProviderKeyPreflightReport = {
    schema: FLEET_PREFLIGHT_SCHEMA,
    ok: probes.every(p => p.ok) && missingNonProbed.length === 0,
    required_keys: deduped,
    ...(nonProbed.length > 0 ? { checked_presence_keys: nonProbed } : {}),
    probes,
  };
  PROBED_SNAPSHOTS.set(report, {
    keyHashes: Object.freeze(keyHashes),
    nonProbedKeyHashes: Object.freeze(nonProbedKeyHashes),
  });
  return report;
}

// ─── Combined non-bypassable preflight gate ──────────────────────────

/**
 * Run both mandatory fail-closed preflight checks in order:
 *   1. Keyless planted-bug selftest (plus preregistration judge check when provided)
 *   2. One-call live key and quota preflight
 *
 * Check 2 is never called if Check 1 fails. Throws FleetPreflightError on any failure.
 */
export async function assertFleetPreflight(options: FleetPreflightOptions = {}): Promise<FleetPreflightResult> {
  const selftest = await runKeylessSelftest({
    plantedFaults: options.plantedFaults,
    probes: options.probes,
    preregistration: options.preregistration,
  });

  if (!selftest.ok) {
    const failed = selftest.checks.filter(c => !c.ok);
    const preregOnly = failed.length > 0 && failed.every(c => c.id === 'prereg-judge-model');
    throw new FleetPreflightError(
      preregOnly ? 'PREREG_JUDGE_CHECK_FAILED' : 'SELFTEST_FAILED',
      `fleet preflight aborted before VM boot (${preregOnly ? 'preregistration judge check' : 'keyless selftest'} failed): `
        + failed.map(c => `${c.id}: ${c.detail}`).join('; '),
      { selftest },
    );
  }

  const keyPreflight = await runProviderKeyPreflight({
    requiredKeys: options.requiredKeys,
    requiredNonProbedKeys: options.requiredNonProbedKeys,
    allowEmptyKeys: options.allowEmptyKeys,
    env: options.env,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });

  if (!keyPreflight.ok) {
    const failed = keyPreflight.probes.filter(p => !p.ok);
    const firstCode = failed[0]?.code ?? 'PROVIDER_PREFLIGHT_HTTP_ERROR';
    throw new FleetPreflightError(
      firstCode,
      'fleet preflight aborted before VM boot (provider key/quota check failed): '
        + failed.map(p => p.detail).join('; '),
      { selftest, key_preflight: keyPreflight },
    );
  }

  const snap = PROBED_SNAPSHOTS.get(keyPreflight) ?? { keyHashes: Object.freeze({}), nonProbedKeyHashes: Object.freeze({}) };
  const checkedAtMs = options.nowMs ? options.nowMs() : Date.now();
  const checkedAt = new Date(checkedAtMs).toISOString();
  const result: FleetPreflightResult = Object.freeze({
    schema: FLEET_PREFLIGHT_SCHEMA,
    ok: true as const,
    checked_at: checkedAt,
    selftest,
    key_preflight: keyPreflight,
  });
  VERIFIED_RESULTS.set(result, {
    keyHashes: snap.keyHashes,
    nonProbedKeyHashes: snap.nonProbedKeyHashes,
    preregKey: preregBindingKey(options.preregistration),
    checkedAtMs: Date.parse(checkedAt),
  });
  return result;
}

// ─── Campaign helpers ────────────────────────────────────────────────

const PROVIDER_TO_KEY: Readonly<Record<string, PreflightKeyEnv>> = {
  gemini: 'GEMINI_API_KEY',
  google: 'GEMINI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

export interface CampaignPreflightLike {
  models?: readonly string[];
  output_caps?: Readonly<Record<string, number>>;
  preregistration?: string;
  preregistration_entry_id?: string;
  judges?: readonly string[];
  cells?: ReadonlyArray<{
    providers?: readonly string[];
    pass?: readonly string[];
    gemini_key_env?: string;
  }>;
}

/**
 * Determine the required probeable provider keys for a campaign manifest and selected cells.
 * Falls back to ['OPENAI_API_KEY'] when a minimal manifest lists no providers/models,
 * matching scoreboard-cli doctor's default.
 */
const NON_PROBED_PROVIDER_TO_KEY: Readonly<Record<string, NonProbedProviderKeyEnv>> = {
  voyage: 'VOYAGE_API_KEY',
  particle: 'PARTICLE_API_KEY',
};

/** Extract non-probed declared keys (VOYAGE_API_KEY, PARTICLE_API_KEY) for env-presence checking (zero API calls). */
function cellDeclaresProviders(c: { providers?: readonly string[]; pass?: readonly string[] }): boolean {
  return (c.pass?.length ?? 0) > 0 || (c.providers?.length ?? 0) > 0;
}

export function requiredNonProbedKeysForCampaign(
  manifest: CampaignPreflightLike | null | undefined,
  cells?: ReadonlyArray<{ providers?: readonly string[]; pass?: readonly string[]; gemini_key_env?: string }>,
): NonProbedProviderKeyEnv[] {
  const keys = new Set<NonProbedProviderKeyEnv>();
  const addKey = (raw: string) => {
    const trimmed = raw.trim();
    if ((NON_PROBED_PROVIDER_KEY_ENVS as readonly string[]).includes(trimmed)) {
      keys.add(trimmed as NonProbedProviderKeyEnv);
      return;
    }
    const lower = trimmed.toLowerCase();
    const prefix = lower.includes(':') ? lower.slice(0, lower.indexOf(':')) : lower;
    const mapped = NON_PROBED_PROVIDER_TO_KEY[prefix];
    if (mapped) keys.add(mapped);
  };
  const targetCells = cells ?? manifest?.cells ?? [];
  const needsManifestFallback = targetCells.length === 0 || targetCells.some(c => !cellDeclaresProviders(c));
  if (needsManifestFallback) {
    for (const m of manifest?.models ?? []) {
      if (m.includes(':')) addKey(m);
    }
  }
  for (const c of targetCells) {
    for (const p of c.pass ?? []) addKey(p);
    for (const p of c.providers ?? []) addKey(p);
  }
  return NON_PROBED_PROVIDER_KEY_ENVS.filter(k => keys.has(k));
}

export function requiredProviderKeysForCampaign(
  manifest: CampaignPreflightLike | null | undefined,
  cells?: ReadonlyArray<{ providers?: readonly string[]; pass?: readonly string[]; gemini_key_env?: string }>,
  opts: { fallbackOpenAI?: boolean } = {},
): PreflightKeyEnv[] {
  const keys = new Set<PreflightKeyEnv>();
  const addTo = (dest: Set<PreflightKeyEnv>, raw: string) => {
    const trimmed = raw.trim();
    if (isKnownKeyEnv(trimmed)) {
      dest.add(trimmed);
      return;
    }
    const lower = trimmed.toLowerCase();
    const prefix = lower.includes(':') ? lower.slice(0, lower.indexOf(':')) : lower;
    const mapped = PROVIDER_TO_KEY[prefix];
    if (mapped) dest.add(mapped);
  };
  const addManifestModels = (dest: Set<PreflightKeyEnv>) => {
    for (const m of manifest?.models ?? []) {
      if (m.includes(':')) addTo(dest, m);
      else addTo(dest, 'openai');
    }
  };

  const targetCells = cells ?? manifest?.cells ?? [];
  if (targetCells.length === 0) {
    addManifestModels(keys);
  } else {
    for (const c of targetCells) {
      const cellKeys = new Set<PreflightKeyEnv>();
      if (!cellDeclaresProviders(c)) addManifestModels(cellKeys);
      let explicitDefaultGemini = false;
      for (const p of c.pass ?? []) {
        if (p.trim() === 'GEMINI_API_KEY') explicitDefaultGemini = true;
        addTo(cellKeys, p);
      }
      for (const p of c.providers ?? []) addTo(cellKeys, p);
      const override = c.gemini_key_env?.trim();
      if (override && isKnownKeyEnv(override)) {
        cellKeys.add(override);
        if (override !== 'GEMINI_API_KEY' && !explicitDefaultGemini) cellKeys.delete('GEMINI_API_KEY');
      }
      if (cellKeys.size === 0 && opts.fallbackOpenAI !== false) {
        const cellHasOnlyNonProbed = requiredNonProbedKeysForCampaign(manifest, [c]).length > 0;
        if (!cellHasOnlyNonProbed) cellKeys.add('OPENAI_API_KEY');
      }
      for (const k of cellKeys) keys.add(k);
    }
  }

  if (keys.size === 0) {
    const hasOnlyNonProbed = requiredNonProbedKeysForCampaign(manifest, cells).length > 0;
    if (hasOnlyNonProbed) return [];
    return opts.fallbackOpenAI === false ? [] : ['OPENAI_API_KEY'];
  }
  const order: PreflightKeyEnv[] = [...PROVIDER_KEY_ENVS, 'BG1_GEMINI_API_KEY'];
  return order.filter(k => keys.has(k));
}

/** Build the preregistration judge check input when a campaign manifest names a preregistration. */
export function campaignPreregistrationCheck(
  manifest: CampaignPreflightLike | null | undefined,
  cwd?: string,
): PreregistrationJudgeInput | undefined {
  if (!manifest?.preregistration || manifest.preregistration.trim() === '') return undefined;
  let observedJudges: readonly string[] | undefined = manifest.judges;
  if (observedJudges === undefined && manifest.output_caps) {
    const fromCaps = Object.keys(manifest.output_caps)
      .filter(k => k.startsWith('judge@'))
      .map(k => k.slice('judge@'.length).trim())
      .filter(Boolean);
    if (fromCaps.length > 0) observedJudges = fromCaps;
  }
  return {
    path: manifest.preregistration.trim(),
    ...(observedJudges !== undefined ? { observedJudges } : {}),
    ...(manifest.preregistration_entry_id ? { entryId: manifest.preregistration_entry_id } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────

const CLI_VALUE_FLAGS = new Set([
  '--keys',
  '--non-probed-keys',
  '--plant',
  '--preregistration',
  '--judge',
  '--entry-id',
  '--proof',
]);
const CLI_BOOL_FLAGS = new Set(['--json', '--allow-empty-keys']);

function validateCliFlags(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (CLI_BOOL_FLAGS.has(arg)) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const name = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (!CLI_VALUE_FLAGS.has(name)) {
        throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `unknown CLI flag "${name}"`);
      }
      if (value.trim() === '') {
        throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `flag ${name} requires a non-empty value`);
      }
      continue;
    }
    if (CLI_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === '' || next.startsWith('--')) {
        throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `flag ${arg} requires a value`);
      }
      i++;
      continue;
    }
    throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `unknown CLI argument "${arg}"`);
  }
}

function parseFlagValues(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === name) {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === '' || next.startsWith('--')) {
        throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `flag ${name} requires a value`);
      }
      out.push(next);
      i++;
    } else if (arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1);
      if (value.trim() === '') {
        throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', `flag ${name} requires a non-empty value`);
      }
      out.push(value);
    }
  }
  return out;
}

function parseSingleFlag(argv: readonly string[], name: string): string | undefined {
  const vals = parseFlagValues(argv, name);
  return vals.length > 0 ? vals[vals.length - 1] : undefined;
}

function parseKeysFlag(argv: readonly string[]): PreflightKeyEnv[] | undefined {
  const vals = parseFlagValues(argv, '--keys');
  if (vals.length === 0) return undefined;
  const raw: string[] = [];
  for (const v of vals) {
    const parts = v.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', '--keys must name at least one provider key env');
    }
    raw.push(...parts);
  }
  for (const k of raw) {
    if (!isKnownKeyEnv(k)) {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        `unknown provider key env "${k}" in --keys; supported: ${PROVIDER_KEY_ENVS.join(', ')}`,
      );
    }
  }
  return raw as PreflightKeyEnv[];
}

function parseNonProbedKeysFlag(argv: readonly string[]): NonProbedProviderKeyEnv[] | undefined {
  const vals = parseFlagValues(argv, '--non-probed-keys');
  if (vals.length === 0) return undefined;
  const raw: string[] = [];
  for (const v of vals) {
    const parts = v.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new FleetPreflightError('INVALID_PREFLIGHT_CONFIG', '--non-probed-keys must name at least one provider key env');
    }
    raw.push(...parts);
  }
  for (const k of raw) {
    if (!(NON_PROBED_PROVIDER_KEY_ENVS as readonly string[]).includes(k)) {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        `unknown non-probed provider key env "${k}" in --non-probed-keys; supported: ${NON_PROBED_PROVIDER_KEY_ENVS.join(', ')}`,
      );
    }
  }
  return raw as NonProbedProviderKeyEnv[];
}

export async function runCli(
  argv: readonly string[],
  deps: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const json = rest.includes('--json');

  try {
    if (cmd !== 'selftest' && cmd !== 'probe-keys' && cmd !== 'check') {
      throw new FleetPreflightError(
        'INVALID_PREFLIGHT_CONFIG',
        'usage: bun eval/runner/fleet-preflight.ts <selftest|probe-keys|check> [--keys K1,K2] [--non-probed-keys K1,K2] [--allow-empty-keys] [--plant <fault>] [--preregistration <path>] [--judge <model>] [--entry-id <id>] [--proof <path>] [--json]',
      );
    }
    validateCliFlags(rest);

    const plantedFaults = parseFlagValues(rest, '--plant') as PlantedFault[];
    const preregPath = parseSingleFlag(rest, '--preregistration');
    const judges = parseFlagValues(rest, '--judge');
    const entryId = parseSingleFlag(rest, '--entry-id');
    const preregistration: PreregistrationJudgeInput | undefined = preregPath
      ? {
          path: preregPath,
          ...(judges.length > 0 ? { observedJudges: judges } : {}),
          ...(entryId ? { entryId } : {}),
        }
      : undefined;

    if (cmd === 'selftest') {
      const report = await runKeylessSelftest({ plantedFaults, preregistration });
      const text = json
        ? JSON.stringify(report, null, 2)
        : [
            `fleet-preflight selftest: ${report.ok ? 'PASS' : 'FAIL'}`,
            ...report.checks.map(c => `  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail}`),
          ].join('\n');
      return report.ok
        ? { code: 0, stdout: text + '\n', stderr: '' }
        : { code: 2, stdout: '', stderr: text + '\n' };
    }

    const allowEmptyKeys = rest.includes('--allow-empty-keys');
    const requiredNonProbedKeys = parseNonProbedKeysFlag(rest);
    const requiredKeys = parseKeysFlag(rest) ?? (allowEmptyKeys || (requiredNonProbedKeys?.length ?? 0) > 0 ? [] : undefined);

    if (cmd === 'probe-keys') {
      const report = await runProviderKeyPreflight({
        requiredKeys,
        requiredNonProbedKeys,
        allowEmptyKeys,
        env: deps.env,
        fetchImpl: deps.fetchImpl,
      });
      const text = json
        ? JSON.stringify(report, null, 2)
        : [
            `fleet-preflight probe-keys: ${report.ok ? 'PASS' : 'FAIL'}`,
            ...report.probes.map(p => `  [${p.ok ? 'PASS' : 'FAIL'}] ${p.key_env}: ${p.detail}`),
          ].join('\n');
      return report.ok
        ? { code: 0, stdout: text + '\n', stderr: '' }
        : { code: 2, stdout: '', stderr: text + '\n' };
    }

    const proofPath = parseSingleFlag(rest, '--proof');
    const keysForProof = requiredKeys ?? [...PROVIDER_KEY_ENVS];
    const proofValid = !!proofPath && keysForProof.length > 0
      && verifyWavePreflightProof(proofPath, keysForProof, { env: deps.env });
    const result = await assertFleetPreflight({
      requiredKeys: proofValid ? [] : requiredKeys,
      requiredNonProbedKeys,
      allowEmptyKeys: proofValid || allowEmptyKeys,
      plantedFaults,
      preregistration,
      env: deps.env,
      fetchImpl: deps.fetchImpl,
    });
    const text = json
      ? JSON.stringify(result, null, 2)
      : [
          'fleet-preflight check: PASS',
          ...result.selftest.checks.map(c => `  [PASS] selftest/${c.id}: ${c.detail}`),
          ...result.key_preflight.probes.map(p => `  [PASS] key/${p.key_env}: ${p.detail}`),
        ].join('\n');
    return { code: 0, stdout: text + '\n', stderr: '' };
  } catch (err) {
    if (err instanceof FleetPreflightError) {
      const payload = { code: err.code, message: err.message, details: err.details };
      const text = json ? JSON.stringify(payload, null, 2) : `fleet-preflight FAIL [${err.code}]: ${err.message}`;
      return { code: 2, stdout: '', stderr: text + '\n' };
    }
    const msg = safeErrorText(err, []);
    const text = json ? JSON.stringify({ code: 'SELFTEST_FAILED', message: msg }, null, 2) : `fleet-preflight FAIL: ${msg}`;
    return { code: 2, stdout: '', stderr: text + '\n' };
  }
}

if (import.meta.main) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.code);
}

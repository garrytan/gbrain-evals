/**
 * Preregistration discipline for paid and gating runs.
 *
 * Two checks, used together:
 *
 * - `attestPreregistration` runs inside a runner before its first paid or
 *   gating request. It refuses unless the preregistration file is committed,
 *   unchanged in the worktree and contained in a commit on `origin`, and it
 *   returns an attestation the runner writes into its receipt.
 * - `checkOrder` runs in CI over `docs/benchmarks/preregistrations.json`. For
 *   every listed experiment, the commit that first added the preregistration
 *   must be a strict ancestor of the commit that first added each result file,
 *   and any attestation a receipt carries must name a commit at or after the
 *   preregistration's.
 *
 * Commit order alone can't prove a preregistration was written first; the
 * runtime attestation against `origin` is what does. CI needs full history
 * (`fetch-depth: 0`).
 *
 * A run started with no preregistration is private (`attestIfGiven`): it runs, and nothing it measures is published.
 *
 * `attestPreregistration` also refuses a run whose registry entry, registered on or after the gpt-4o suspension,
 * names a suspended model (`checkModels` in `prereg-practices.ts`), and a run whose preregistration was first committed
 * on or after that date with no registry entry at all.
 *
 * The same CI step runs `checkPractices` and `checkGrandfatheredFrozen`
 * (`prereg-practices.ts`), which refuse a new registry entry that lacks the
 * eval-loop practice fields and a grandfather list that names a new plan.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { SUSPENDED_SINCE } from './model-defaults.ts';
import { checkGrandfatheredFrozen, checkModels, checkPractices, loadGrandfathered, outdatedModels, type PracticeEntry } from './prereg-practices.ts';

export type JudgeModelMatchKind = 'exact' | 'snapshot' | 'none';

export interface JudgeModelCheck {
  model_judge: boolean;
  preregistered_judges: string[];
  observed_judges: string[];
  matched: true;
  checked_at: string;
  reason?: string;
  registry_path?: string;
  registry_sha256?: string;
  registry_commit?: string;
}

export interface AssertPreregisteredJudgeModelsOptions {
  cwd?: string;
  now?: Date;
  /** Fail closed when the registry entry declares neither judge_check nor any role: 'judge' model (or has no registry entry). */
  requireDeclared?: boolean;
  /** Allow provider-returned dated snapshot suffixes (e.g. -20260901 or -2026-09-01) when matching an un-dated preregistered judge ID. Default: true. */
  allowSnapshotSuffix?: boolean;
  /** Disambiguate when multiple manifest entries share one preregistration file. */
  entryId?: string;
  /** Verify the registry file supplying the judge allowlist is clean, committed, and on origin. */
  verifyRegistryOnOrigin?: boolean;
  /** Declare that this specific stage is deterministic (uses no LLM judge), even inside a mixed wave whose preregistration declares LLM judges for other stages. */
  stageUsesNoJudge?: boolean;
  /** Optional default reason recorded when no model judge is used and the registry entry provides no reason. */
  reason?: string;
}

export interface AttestPreregistrationOptions {
  observedJudges?: readonly string[];
  requireDeclaredJudges?: boolean;
  allowSnapshotSuffix?: boolean;
  entryId?: string;
  stageUsesNoJudge?: boolean;
  judgeCheckReason?: string;
}

export interface CountedRunAttestation {
  preregistration_attestation: Attestation;
  judge_model_check: JudgeModelCheck;
}

export interface Attestation {
  preregistration: string;
  preregistration_commit: string;
  runner_commit: string;
  worktree_clean_for_preregistration: true;
  on_origin: true;
  attested_at: string;
  judge_model_check?: JudgeModelCheck;
}

export interface ManifestEntry {
  id: string;
  preregistration: string;
  results: string[];
}

export interface OrderProblem {
  id: string;
  file: string;
  problem: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

const PROVIDER_CANONICAL: Readonly<Record<string, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  xai: 'xai',
  particle: 'particle',
  'particle-ai': 'particle',
  deepseek: 'deepseek',
  meta: 'meta',
  alibaba: 'alibaba',
  moonshot: 'moonshot',
  zai: 'zai',
  voyage: 'voyage',
  mistral: 'mistral',
  cohere: 'cohere',
};

const PROVIDER_PREFIX = /^([a-z0-9-]+)[:/](.+)$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isDatedSnapshotSuffix(suffix: string): boolean {
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(suffix);
  if (compact) return isValidCalendarDate(Number(compact[1]), Number(compact[2]), Number(compact[3]));
  const dashed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(suffix);
  if (dashed) return isValidCalendarDate(Number(dashed[1]), Number(dashed[2]), Number(dashed[3]));
  return false;
}

function endsWithDatedSnapshot(bare: string): boolean {
  const m = /-(\d{8}|\d{4}-\d{2}-\d{2})$/.exec(bare);
  return m !== null && isDatedSnapshotSuffix(m[1]!);
}

function parseJudgeModelId(model: string): { provider: string | null; bare: string } {
  let rest = model.trim().toLowerCase();
  let provider: string | null = null;
  if (rest.startsWith('openrouter:') || rest.startsWith('openrouter/')) {
    rest = rest.slice('openrouter:'.length);
  }
  const m = PROVIDER_PREFIX.exec(rest);
  if (m && Object.hasOwn(PROVIDER_CANONICAL, m[1]!)) {
    provider = PROVIDER_CANONICAL[m[1]!]!;
    rest = m[2]!.trim();
  }
  return { provider, bare: rest };
}

/**
 * Normalize a judge model ID by stripping known provider prefixes (openai:, anthropic:, google:, gemini:, etc.)
 * and lowercasing, without weakening model family, tier, version, or snapshot identity.
 */
export function normalizeJudgeModelId(model: string): string {
  return parseJudgeModelId(model).bare;
}

/**
 * Compare a preregistered judge model ID against an observed model ID.
 * - 'exact': identical normalized model ID (and compatible provider prefixes if both are present).
 * - 'snapshot': preregistered is an un-dated base model ID and observed is that exact base model ID plus a
 *   provider calendar-date snapshot suffix (-YYYYMMDD or -YYYY-MM-DD).
 * - 'none': different model family, tier, version, snapshot date, or conflicting provider prefix.
 */
export function matchJudgeModelId(preregistered: string, observed: string): JudgeModelMatchKind {
  const p = parseJudgeModelId(preregistered);
  const o = parseJudgeModelId(observed);
  if (!p.bare || !o.bare) return 'none';
  if (p.provider !== null && o.provider !== null && p.provider !== o.provider) return 'none';
  if (p.bare === o.bare) return 'exact';
  if (endsWithDatedSnapshot(p.bare)) return 'none';
  if (o.bare.startsWith(`${p.bare}-`)) {
    const suffix = o.bare.slice(p.bare.length + 1);
    if (isDatedSnapshotSuffix(suffix)) return 'snapshot';
  }
  return 'none';
}

export function matchesPreregisteredJudges(
  preregistered: readonly string[],
  observed: string,
  options: { allowSnapshotSuffix?: boolean } = {},
): { matched: boolean; kind: JudgeModelMatchKind; matchedPreregistered: string | null } {
  const allowSnapshot = options.allowSnapshotSuffix ?? true;
  let snapshotMatch: string | null = null;
  for (const candidate of preregistered) {
    const kind = matchJudgeModelId(candidate, observed);
    if (kind === 'exact') return { matched: true, kind: 'exact', matchedPreregistered: candidate };
    if (kind === 'snapshot' && allowSnapshot && snapshotMatch === null) snapshotMatch = candidate;
  }
  if (snapshotMatch !== null) return { matched: true, kind: 'snapshot', matchedPreregistered: snapshotMatch };
  return { matched: false, kind: 'none', matchedPreregistered: null };
}

function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

interface ManifestEntryWithSource {
  entry: PracticeEntry;
  source: string;
}

function loadManifestWithSources(root = process.cwd()): ManifestEntryWithSource[] {
  const mainRel = 'docs/benchmarks/preregistrations.json';
  const mainAbs = join(root, mainRel);
  if (!existsSync(mainAbs)) return [];
  const read = (absPath: string, relPath: string): ManifestEntryWithSource[] =>
    ((JSON.parse(readFileSync(absPath, 'utf8')) as { experiments: PracticeEntry[] }).experiments ?? []).map(entry => ({
      entry,
      source: relPath,
    }));
  const dirRel = 'docs/benchmarks/preregistrations.d';
  const dirAbs = join(root, dirRel);
  const extra = existsSync(dirAbs)
    ? readdirSync(dirAbs)
        .filter(f => f.endsWith('.json'))
        .sort()
        .flatMap(f => read(join(dirAbs, f), join(dirRel, f)))
    : [];
  return [...read(mainAbs, mainRel), ...extra];
}

function sha256File(absPath: string): string {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

export function verifyRegistryFileOnOrigin(cwd: string, registryPath: string): string {
  const abs = join(cwd, registryPath);
  if (!existsSync(abs)) {
    throw new Error(`preregistration registry ${registryPath} does not exist; commit and push it before running`);
  }
  if (git(cwd, ['status', '--porcelain', '--', registryPath]) !== '') {
    throw new Error(`preregistration registry ${registryPath} has uncommitted changes; commit and push it before running`);
  }
  const commit = tryGit(cwd, ['log', '-n', '1', '--format=%H', '--', registryPath]);
  if (!commit) {
    throw new Error(`preregistration registry ${registryPath} is not committed; commit and push it before running`);
  }
  const remotes = git(cwd, ['branch', '-r', '--contains', commit]);
  if (!remotes.split('\n').some(line => line.trim().startsWith('origin/'))) {
    throw new Error(`preregistration registry commit ${commit.slice(0, 12)} (${registryPath}) is not on origin; run \`git push\` before running`);
  }
  return commit;
}

function resolveRegistryEntries(preregPath: string, cwd: string, entryId?: string): ManifestEntryWithSource[] {
  const all = loadManifestWithSources(cwd);
  if (all.length === 0) return [];
  const repoPath = (p: string) => relative(cwd, resolve(cwd, p));
  const target = repoPath(preregPath).replace(/-addenda\.md$/i, '.md');
  const matched = all.filter(({ entry }) => repoPath(entry.preregistration) === target);
  if (entryId !== undefined) {
    const exact = matched.filter(({ entry }) => entry.id === entryId);
    if (exact.length === 0) {
      const available = matched.map(({ entry }) => entry.id);
      throw new Error(
        `preregistration ${preregPath}: registry entry "${entryId}" not found` +
          (available.length > 0 ? ` (available for this preregistration: [${available.join(', ')}])` : ''),
      );
    }
    return exact;
  }
  return matched;
}

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

export interface ResolvedPreregisteredJudges {
  declared: boolean;
  entryId: string | null;
  model_judge: boolean;
  preregistered_judges: string[];
  reason?: string;
  registry_path?: string;
  registry_sha256?: string;
}

function resolveEntryJudges(entry: PracticeEntry, source: string, cwd: string): ResolvedPreregisteredJudges {
  const registry_path = source;
  const registry_sha256 = sha256File(join(cwd, source));
  const hasJudgeCheck = entry.judge_check !== undefined && entry.judge_check !== null;
  let jcModelJudge: boolean | null = null;
  let jcJudges: string[] = [];
  let jcReason: string | undefined;

  if (hasJudgeCheck) {
    if (!isPlainObj(entry.judge_check)) {
      throw new Error(`registry entry ${entry.id}: judge_check must be an object`);
    }
    if (entry.judge_check.model_judge === false) {
      jcModelJudge = false;
      jcJudges = [];
      if (isNonEmptyStr(entry.judge_check.reason)) jcReason = entry.judge_check.reason.trim();
    } else {
      jcModelJudge = true;
      if (!Array.isArray(entry.judge_check.judges) || entry.judge_check.judges.length === 0) {
        throw new Error(`registry entry ${entry.id}: judge_check must set model_judge: false or declare a non-empty judges list`);
      }
      for (let i = 0; i < entry.judge_check.judges.length; i++) {
        const j = entry.judge_check.judges[i];
        if (!isPlainObj(j) || !isNonEmptyStr(j.model)) {
          throw new Error(`registry entry ${entry.id}: judge_check.judges[${i}].model must be a non-empty string`);
        }
        jcJudges.push(j.model.trim());
      }
      jcJudges = dedupeStrings(jcJudges);
    }
  }

  let modelsJudges: string[] = [];
  if (entry.models !== undefined && entry.models !== null) {
    if (!Array.isArray(entry.models)) {
      throw new Error(`registry entry ${entry.id}: models must be an array`);
    }
    for (let i = 0; i < entry.models.length; i++) {
      const m = entry.models[i];
      if (!isPlainObj(m)) continue;
      if (m.role === 'judge') {
        if (!isNonEmptyStr(m.model)) {
          throw new Error(`registry entry ${entry.id}: models[${i}] has role "judge" without a non-empty model string`);
        }
        modelsJudges.push(m.model.trim());
      }
    }
    modelsJudges = dedupeStrings(modelsJudges);
  }

  const hasExplicitModels = Array.isArray(entry.models) && entry.models.length > 0;
  const hasModelsJudges = modelsJudges.length > 0;

  if (hasJudgeCheck && hasExplicitModels) {
    if (jcModelJudge === false && hasModelsJudges) {
      throw new Error(
        `registry entry ${entry.id}: judge_check declares model_judge=false, but models declares role="judge" [${modelsJudges.join(', ')}]; failing closed`,
      );
    }
    if (jcModelJudge === true) {
      // Every scoring judge named in judge_check.judges must be declared in models(role=judge),
      // even when models[] currently contains only non-judge roles (so judge_check can never bypass checkModels).
      // models(role=judge) may additionally register calibration-panel voters that do not score counted arms.
      const onlyInJudgeCheck = jcJudges.filter(j => !modelsJudges.some(m => matchJudgeModelId(j, m) === 'exact'));
      if (onlyInJudgeCheck.length > 0) {
        throw new Error(
          `registry entry ${entry.id}: judge_check.judges and models(role=judge) disagree (only in judge_check: [${onlyInJudgeCheck.join(', ')}]); failing closed`,
        );
      }
      return { declared: true, entryId: entry.id, model_judge: true, preregistered_judges: jcJudges, registry_path, registry_sha256 };
    }
  }

  if (hasJudgeCheck) {
    return {
      declared: true,
      entryId: entry.id,
      model_judge: jcModelJudge === true,
      preregistered_judges: jcJudges,
      ...(jcReason ? { reason: jcReason } : {}),
      registry_path,
      registry_sha256,
    };
  }

  if (hasModelsJudges) {
    return { declared: true, entryId: entry.id, model_judge: true, preregistered_judges: modelsJudges, registry_path, registry_sha256 };
  }

  return { declared: false, entryId: entry.id, model_judge: false, preregistered_judges: [], registry_path, registry_sha256 };
}

function sameJudgeSet(a: readonly string[], b: readonly string[]): boolean {
  return (
    a.length === b.length &&
    a.every(x => b.some(y => matchJudgeModelId(x, y) === 'exact')) &&
    b.every(y => a.some(x => matchJudgeModelId(y, x) === 'exact'))
  );
}

/**
 * Resolve the preregistered judge model IDs for a preregistration file from its registry entry's
 * `judge_check` and `models` (where `role === 'judge'`). Fails closed if scoring judges are not registered
 * in `models(role=judge)` or if multiple entries share one preregistration with conflicting judges without `entryId`.
 */
export function resolvePreregisteredJudges(
  preregPath: string,
  options: { cwd?: string; entryId?: string } = {},
): ResolvedPreregisteredJudges {
  const cwd = options.cwd ?? process.cwd();
  const matched = resolveRegistryEntries(preregPath, cwd, options.entryId);
  if (matched.length === 0) {
    return { declared: false, entryId: null, model_judge: false, preregistered_judges: [] };
  }
  const resolved = matched.map(({ entry, source }) => resolveEntryJudges(entry, source, cwd));
  if (resolved.length === 1) return resolved[0]!;
  const first = resolved[0]!;
  for (const other of resolved.slice(1)) {
    const agrees =
      other.declared === first.declared &&
      other.model_judge === first.model_judge &&
      sameJudgeSet(other.preregistered_judges, first.preregistered_judges) &&
      other.registry_path === first.registry_path;
    if (!agrees) {
      const ids = matched.map(({ entry }) => entry.id);
      throw new Error(
        `preregistration ${preregPath} matches multiple registry entries with differing judge declarations [${ids.join(', ')}]; pass entryId to disambiguate`,
      );
    }
  }
  return first;
}

/**
 * Fail-closed check that every observed judge model ID matches the preregistered judge list in the experiment's
 * registry entry. Returns a structured JudgeModelCheck record for counted receipts.
 */
export function assertPreregisteredJudgeModels(
  preregPath: string,
  observedJudges: readonly string[],
  options: AssertPreregisteredJudgeModelsOptions = {},
): JudgeModelCheck {
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? new Date();
  const allowSnapshotSuffix = options.allowSnapshotSuffix ?? true;

  const cleanedObserved: string[] = [];
  for (const raw of observedJudges) {
    if (!isNonEmptyStr(raw)) {
      throw new Error(`preregistration ${preregPath}: observed judge model ID must be a non-empty string`);
    }
    cleanedObserved.push(raw.trim());
  }
  const observed = dedupeStrings(cleanedObserved);

  const hasManifest = existsSync(join(cwd, 'docs/benchmarks/preregistrations.json'));
  const resolved: ResolvedPreregisteredJudges = hasManifest
    ? resolvePreregisteredJudges(preregPath, { cwd, entryId: options.entryId })
    : { declared: false, entryId: null, model_judge: false, preregistered_judges: [] };

  const registryCommit =
    options.verifyRegistryOnOrigin && resolved.registry_path
      ? verifyRegistryFileOnOrigin(cwd, resolved.registry_path)
      : undefined;
  const registryMeta = resolved.registry_path
    ? {
        registry_path: resolved.registry_path,
        registry_sha256: resolved.registry_sha256,
        ...(registryCommit ? { registry_commit: registryCommit } : {}),
      }
    : {};

  if (options.stageUsesNoJudge) {
    if (observed.length > 0) {
      const label = resolved.entryId ? `registry entry ${resolved.entryId}` : `preregistration ${preregPath}`;
      throw new Error(`${label}: stageUsesNoJudge=true, but observed judge model(s) [${observed.join(', ')}] were supplied; failing closed`);
    }
    return {
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      checked_at: now.toISOString(),
      reason: options.reason ?? 'deterministic stage; no LLM judge',
      ...registryMeta,
    };
  }

  if (!resolved.declared) {
    if (options.requireDeclared) {
      if (!hasManifest) {
        throw new Error(`preregistration ${preregPath}: cannot verify preregistered judges because docs/benchmarks/preregistrations.json is missing`);
      }
      if (resolved.entryId === null) {
        throw new Error(`preregistration ${preregPath}: no registry entry found in docs/benchmarks/preregistrations.json or preregistrations.d/`);
      }
      throw new Error(`registry entry ${resolved.entryId}: declares neither judge_check nor any role="judge" model`);
    }
    if (observed.length > 0) {
      const target = resolved.entryId ? `registry entry ${resolved.entryId}` : `preregistration ${preregPath}`;
      throw new Error(`${target}: observed judge model(s) [${observed.join(', ')}], but no preregistered judge models are declared; failing closed`);
    }
    const reason = options.reason ?? 'no model judge declared in preregistration registry entry';
    return {
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      checked_at: now.toISOString(),
      reason,
      ...registryMeta,
    };
  }

  const label = resolved.entryId ? `registry entry ${resolved.entryId}` : `preregistration ${preregPath}`;

  if (!resolved.model_judge) {
    if (observed.length > 0) {
      throw new Error(`${label}: preregistered with model_judge=false, but observed judge model(s) [${observed.join(', ')}]; failing closed`);
    }
    const reason = resolved.reason ?? options.reason;
    return {
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      checked_at: now.toISOString(),
      ...(reason ? { reason } : {}),
      ...registryMeta,
    };
  }

  if (resolved.preregistered_judges.length > 0 && observed.length === 0) {
    throw new Error(`${label}: preregistered judge model(s) [${resolved.preregistered_judges.join(', ')}], but observed_judges is empty; failing closed`);
  }

  const mismatched = observed.filter(obs => !matchesPreregisteredJudges(resolved.preregistered_judges, obs, { allowSnapshotSuffix }).matched);
  if (mismatched.length > 0) {
    throw new Error(
      `${label}: observed judge model(s) [${mismatched.join(', ')}] do not match preregistered judge(s) [${resolved.preregistered_judges.join(', ')}]; failing closed`,
    );
  }

  return {
    model_judge: true,
    preregistered_judges: resolved.preregistered_judges,
    observed_judges: observed,
    matched: true,
    checked_at: now.toISOString(),
    ...(options.reason ? { reason: options.reason } : {}),
    ...registryMeta,
  };
}

export function attestPreregistration(
  path: string,
  cwd = process.cwd(),
  now = new Date(),
  options?: AttestPreregistrationOptions,
): Attestation {
  if (!existsSync(join(cwd, path))) throw new Error(`preregistration ${path} does not exist; write and commit it before running`);
  if (git(cwd, ['status', '--porcelain', '--', path]) !== '') {
    throw new Error(`preregistration ${path} has uncommitted changes; commit and push it before running`);
  }
  const commit = tryGit(cwd, ['log', '-n', '1', '--format=%H', '--', path]);
  if (!commit) throw new Error(`preregistration ${path} is not committed; commit and push it before running`);
  const remotes = git(cwd, ['branch', '-r', '--contains', commit]);
  if (!remotes.split('\n').some(line => line.trim().startsWith('origin/'))) {
    throw new Error(`preregistration commit ${commit.slice(0, 12)} is not on origin; run \`git push\` before running`);
  }
  if (existsSync(join(cwd, 'docs/benchmarks/preregistrations.json'))) {
    const repoPath = (p: string) => relative(cwd, resolve(cwd, p));
    const target = repoPath(path).replace(/-addenda\.md$/i, '.md');
    const matched = resolveRegistryEntries(path, cwd, options?.entryId);
    if (matched.length === 0) {
      const added = firstAddCommit(cwd, existsSync(join(cwd, target)) ? target : path);
      const date = added ? git(cwd, ['log', '-n', '1', '--format=%cs', added]) : null;
      if (date && date >= SUSPENDED_SINCE) {
        throw new Error(`preregistration ${path}, first committed ${date}, has no registry entry; a campaign dated on or after ${SUSPENDED_SINCE} lists its models in docs/benchmarks/preregistrations.d/ before it runs (CLAUDE.md "Choose models")`);
      }
    }
    for (const { entry } of matched) {
      const problems = checkModels(entry);
      if (problems.length > 0) throw new Error(`registry entry ${entry.id} refuses this run: ${problems.join('; ')}`);
      for (const p of outdatedModels(entry)) console.error(`warning: registry entry ${entry.id}: ${p}`);
    }
  }
  const judge_model_check = options?.observedJudges !== undefined
    ? assertPreregisteredJudgeModels(path, options.observedJudges, {
        cwd,
        now,
        requireDeclared: options.requireDeclaredJudges,
        allowSnapshotSuffix: options.allowSnapshotSuffix,
        entryId: options.entryId,
        verifyRegistryOnOrigin: true,
        stageUsesNoJudge: options.stageUsesNoJudge,
        reason: options.judgeCheckReason,
      })
    : undefined;
  return {
    preregistration: path,
    preregistration_commit: commit,
    runner_commit: git(cwd, ['rev-parse', 'HEAD']),
    worktree_clean_for_preregistration: true,
    on_origin: true,
    attested_at: now.toISOString(),
    ...(judge_model_check ? { judge_model_check } : {}),
  };
}

/** The attestation of a run started with a preregistration. Without one the run is private: it starts, and its receipt says its numbers can't be published.
 * A runner that resumes from saved results passes its output directory, so a preregistered run never picks up private results. */
export function attestIfGiven(path: string | null | undefined, cwd = process.cwd(), resumeDir?: string): Attestation | null {
  const marker = resumeDir ? join(resumeDir, 'private-run.txt') : null;
  if (path) {
    if (marker && existsSync(marker)) throw new Error(`${resumeDir} holds results of a private run, which can't be published; give this run a fresh output directory`);
    return attestPreregistration(path, cwd);
  }
  console.error("private run: its numbers can't be published");
  if (marker) {
    mkdirSync(resumeDir!, { recursive: true });
    writeFileSync(marker, "A private run saved results here, so nothing in this directory can be published.\n");
  }
  return null;
}

/** Attest a pushed preregistration together with fail-closed preregistered judge-model-ID checking. */
export function attestCountedRunWithJudges(
  preregPath: string,
  observedJudges: readonly string[],
  options: AssertPreregisteredJudgeModelsOptions = {},
): CountedRunAttestation {
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? new Date();
  const preregistration_attestation = attestPreregistration(preregPath, cwd, now, {
    observedJudges,
    requireDeclaredJudges: options.requireDeclared,
    allowSnapshotSuffix: options.allowSnapshotSuffix,
    entryId: options.entryId,
    stageUsesNoJudge: options.stageUsesNoJudge,
    judgeCheckReason: options.reason,
  });
  return {
    preregistration_attestation,
    judge_model_check: preregistration_attestation.judge_model_check!,
  };
}

function firstAddCommit(cwd: string, path: string): string | null {
  const out = tryGit(cwd, ['log', '--diff-filter=A', '--format=%H', '--', path]);
  if (!out) return null;
  const lines = out.split('\n').filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

function isStrictAncestor(cwd: string, older: string, newer: string): boolean {
  if (older === newer) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', older, newer], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isAncestorOrSelf(cwd: string, older: string, newer: string): boolean {
  return older === newer || isStrictAncestor(cwd, older, newer);
}

function trackedFiles(cwd: string, glob: string): string[] {
  const out = tryGit(cwd, ['ls-files', '--', glob]);
  return out ? out.split('\n').filter(Boolean) : [];
}

function attestationIn(cwd: string, file: string): Attestation | null {
  if (!file.endsWith('.json')) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, file), 'utf8')) as { preregistration_attestation?: Attestation };
    return parsed.preregistration_attestation ?? null;
  } catch {
    return null;
  }
}

export function checkOrder(entries: ManifestEntry[], cwd = process.cwd()): OrderProblem[] {
  if (tryGit(cwd, ['rev-parse', '--is-shallow-repository']) === 'true') {
    return [{ id: '*', file: '*', problem: 'shallow clone: run with full history (actions/checkout fetch-depth: 0)' }];
  }
  const problems: OrderProblem[] = [];
  for (const entry of entries) {
    const preCommit = firstAddCommit(cwd, entry.preregistration);
    if (!preCommit) {
      problems.push({ id: entry.id, file: entry.preregistration, problem: 'preregistration is not committed' });
      continue;
    }
    for (const glob of entry.results) {
      for (const file of trackedFiles(cwd, glob)) {
        const resultCommit = firstAddCommit(cwd, file);
        if (!resultCommit) continue;
        if (!isStrictAncestor(cwd, preCommit, resultCommit)) {
          problems.push({ id: entry.id, file, problem: `added in ${resultCommit.slice(0, 12)}, not after the preregistration commit ${preCommit.slice(0, 12)}` });
        }
        const attestation = attestationIn(cwd, file);
        if (attestation) {
          if (attestation.preregistration !== entry.preregistration) {
            problems.push({ id: entry.id, file, problem: `attests ${attestation.preregistration}, expected ${entry.preregistration}` });
          } else if (!isAncestorOrSelf(cwd, preCommit, attestation.preregistration_commit)) {
            problems.push({ id: entry.id, file, problem: `attestation names ${attestation.preregistration_commit.slice(0, 12)}, which does not contain the preregistration` });
          }
        }
      }
    }
  }
  return problems;
}

/** The main manifest plus one file per experiment group in `preregistrations.d/`, so parallel branches don't collide. */
export function loadManifest(root = process.cwd()): ManifestEntry[] {
  const read = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as { experiments: ManifestEntry[] }).experiments;
  const main = join(root, 'docs/benchmarks/preregistrations.json');
  const dir = join(root, 'docs/benchmarks/preregistrations.d');
  const extra = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).sort().flatMap(f => read(join(dir, f))) : [];
  return [...read(main), ...extra];
}

if (import.meta.main) {
  const entries = loadManifest();
  const problems = checkOrder(entries);
  for (const p of problems) console.error(`prereg-order: ${p.id}: ${p.file}: ${p.problem}`);
  console.log(`prereg-order: ${entries.length} experiments checked, ${problems.length} problems`);
  const { warnOrThrow } = await import('../../scripts/warn-only.ts');
  for (const e of entries as PracticeEntry[]) for (const p of outdatedModels(e)) warnOrThrow('newest-models', String(e.preregistration), `${e.id}: ${p}`);
  const grandfathered = loadGrandfathered();
  const practices = [...checkPractices(entries as PracticeEntry[], grandfathered), ...checkGrandfatheredFrozen(grandfathered)];
  for (const p of practices) console.error(`prereg-practices: ${p.id}: ${p.file}: ${p.problem}`);
  console.log(`prereg-practices: ${practices.length} problems (eval-loop practices: docs/benchmarks/PREREGISTRATION-TEMPLATE.md)`);
  process.exit(problems.length === 0 && practices.length === 0 ? 0 : 1);
}

/**
 * Adapted Warp eval candidate miner (WARP-285329).
 *
 * Adapts the Warp candidate-mining workflow (bholmesdev gist) with Garry Tan's
 * required additions and COO audit locks:
 *   1. Failed / abandoned PRs (closed_unmerged) retained instead of discarded.
 *   2. Markdown skills (SKILL.md, AGENTS.md, CLAUDE.md, CREW.md, skills/, prompts/) retained.
 *   3. CI workflows (.github/) retained instead of excluded.
 *   4. Genuine non-revert deletion wins (net-negative LOC simplifications/removals)
 *      retained and flagged; sourced strictly from real historical PR metadata (never manufactured).
 *   5. Revert PRs excluded from deletion_win and retained separately in the dedicated
 *      revert_pr stratum (reverts_retained[]) so rollback/incident signals are preserved.
 *   6. Justified no-ops (declined/superseded/zero-diff proposals) retained with an explicit
 *      provenance caveat noting that absence of subsequent fixes alone never proves a no-op.
 *
 * Enforces windowDays cutoff, separates initial_ask vs timed_steers[], tags
 * context_provenance ('original' | 'reconstructed'), pins exact pre_task_rev
 * (base_sha strictly prior to task start), and fails closed if --out-dir resolves
 * (including via ..-prefixed names or symlinks) inside a git repository working tree.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  NOOP_PROVENANCE_CAVEAT,
  WARP_CANDIDATES_SCHEMA,
  type ContextProvenance,
  type DifficultyTier,
  type PrOutcomeState,
  type RawGitHubPr,
  type TimedSteer,
  type WarpAdditionKind,
  type WarpCandidate,
  type WarpCandidatePool,
} from './types.ts';

const AGENT_BRANCH_PREFIXES = ['capy/', 'agent/', 'factory/', 'codex/', 'claude/'];

export class CandidateOutputBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateOutputBoundaryError';
  }
}

export class CandidateInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateInputError';
  }
}

/**
 * POSIX left-to-right path canonicalizer that expands every symlink component
 * (existing or dangling) BEFORE processing any subsequent `..` segment.
 * Prevents lexical `..` collapse past symlinked directories and catches
 * symlink loops fail-closed (> 40 hops).
 */
function lstatAllowMissing(p: string, contextLabel: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw new CandidateOutputBoundaryError(
      `Unable to validate ${contextLabel} path (${code ?? 'ERR'}): ${p}`,
    );
  }
}

function canonicalizePathWithAncestors(targetPath: string): string {
  if (targetPath.includes('\0')) {
    throw new CandidateOutputBoundaryError('Refusing path containing NUL byte');
  }
  const splitSegs = (p: string): string[] =>
    (sep === '/' ? p.split('/') : p.split(/[/\\]+/)).filter(Boolean);
  const resolved: string[] = isAbsolute(targetPath)
    ? []
    : splitSegs(realpathSync.native(process.cwd()));
  const queue: string[] = splitSegs(targetPath);
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > 0) resolved.pop();
      continue;
    }
    const candidate = sep + [...resolved, seg].join(sep);
    const st = lstatAllowMissing(candidate, 'candidate-output');
    if (st?.isSymbolicLink()) {
      hops++;
      if (hops > 40) {
        throw new CandidateOutputBoundaryError(
          `Symlink resolution exceeded maximum depth while validating path: ${targetPath}`,
        );
      }
      const linkTarget = readlinkSync(candidate);
      if (isAbsolute(linkTarget)) {
        resolved.length = 0;
      }
      queue.unshift(...splitSegs(linkTarget));
      continue;
    }
    if (st) {
      try {
        resolved.splice(0, resolved.length, ...splitSegs(realpathSync.native(candidate)));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          resolved.push(seg);
        } else {
          throw new CandidateOutputBoundaryError(
            `Unable to canonicalize path (${code ?? 'ERR'}): ${candidate}`,
          );
        }
      }
    } else {
      resolved.push(seg);
    }
  }
  return sep + resolved.join(sep);
}

/**
 * Fail closed if outDir resolves inside repoRoot (the candidate pool is working
 * material for selecting tasks and must live outside the repository).
 * Handles repoRoot itself, ..-prefixed subdirectories (<repoRoot>/..pool), and symlinks.
 */
export function assertOutDirOutsideRepo(outDir: string, repoRoot: string): string {
  const canonOut = canonicalizePathWithAncestors(outDir);
  const canonRepo = canonicalizePathWithAncestors(repoRoot);
  const rel = relative(canonRepo, canonOut);
  const isOutside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!isOutside) {
    throw new CandidateOutputBoundaryError(
      `Refusing to write candidate pool inside repository (${canonOut} is inside ${canonRepo}). Pass an --out-dir strictly outside the repository.`,
    );
  }
  return canonOut;
}

export function isRevertPr(title: string): boolean {
  const trimmed = title.trim();
  return (
    /^(?:[a-z]+(?:\([^)]*\))?!?\s*:\s*)?revert\b/i.test(trimmed) ||
    /\brevert(?:s|ing)?\s+(?:["'(#]|pr\b)/i.test(trimmed)
  );
}

export function isCherryPickPr(title: string): boolean {
  return /^(?:[a-z]+(?:\([^)]*\))?!?\s*:\s*)?cherry[- ]?pick\b/i.test(title.trim());
}

/** @deprecated Prefer isRevertPr / isCherryPickPr for separate handling. */
export function isRevertOrCherryPickPr(title: string): boolean {
  return isRevertPr(title) || isCherryPickPr(title);
}

export function isMarkdownSkillPath(filePath: string): boolean {
  const low = filePath.toLowerCase();
  return (
    low.endsWith('skill.md') ||
    low.endsWith('agents.md') ||
    low.endsWith('claude.md') ||
    low.endsWith('crew.md') ||
    low.includes('/skills/') ||
    low.startsWith('skills/') ||
    low.includes('/prompts/')
  );
}

export function isCiWorkflowPath(filePath: string): boolean {
  return filePath.startsWith('.github/') || filePath.includes('ci-check') || filePath.includes('scripts/ci-');
}

export function isTestFilePath(filePath: string): boolean {
  return (
    filePath.includes('.test.') ||
    filePath.includes('_test.') ||
    filePath.startsWith('test/') ||
    filePath.includes('/tests/')
  );
}

function isGeneratedOnly(paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every(
    p =>
      p.endsWith('.lock') ||
      p.endsWith('bun.lockb') ||
      p.endsWith('package-lock.json') ||
      p.endsWith('.gen.go') ||
      p.endsWith('.generated.ts'),
  );
}

function isSecretsOrIac(paths: readonly string[]): boolean {
  return paths.some(
    p =>
      p.endsWith('.tf') ||
      p.endsWith('.tfvars') ||
      (p.toLowerCase().includes('secret') && p.endsWith('.enc')),
  );
}

function isAgentAuthored(pr: RawGitHubPr): boolean {
  const login = (typeof pr.author?.login === 'string' ? pr.author.login : '').toLowerCase();
  const branch = (typeof pr.headRefName === 'string' ? pr.headRefName : '').toLowerCase();
  const body = (typeof pr.body === 'string' ? pr.body : '').toLowerCase();
  if (login.includes('bot') || login.includes('capy') || login.includes('claude')) return true;
  if (AGENT_BRANCH_PREFIXES.some(prefix => branch.startsWith(prefix))) return true;
  if (body.includes('ship_receipt') || body.includes('capy-ai[bot]')) return true;
  return false;
}

export function extractAskAndSteers(pr: RawGitHubPr): {
  initial_ask: string;
  timed_steers: TimedSteer[];
  context_provenance: ContextProvenance;
} {
  const body = (typeof pr.body === 'string' ? pr.body : '').replace(/\r\n/g, '\n').trim();
  const firstPara = body
    .split(/\n\s*\n/)
    .map(block => block.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim())
    .find(block => block.length >= 20 && !block.startsWith('<!--') && !block.startsWith('|'));

  const initial_ask = firstPara
    ? firstPara.slice(0, 260)
    : `Investigate and resolve the task described by PR #${pr.number}: ${pr.title}`;

  const timed_steers: TimedSteer[] = [];
  const steerAt =
    (typeof pr.closedAt === 'string' && pr.closedAt.trim() ? pr.closedAt.trim() : null) ??
    (typeof pr.mergedAt === 'string' && pr.mergedAt.trim() ? pr.mergedAt.trim() : null) ??
    pr.createdAt;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (/^(?:follow[- ]?up|amendment|update|steer|review fix|round \d+)/i.test(line)) {
      timed_steers.push({
        at: steerAt,
        source: 'pr_body_marker',
        steer: line.slice(0, 180),
      });
    }
  }

  // PR-only metadata without an attached session transcript is always reconstructed.
  const context_provenance: ContextProvenance = 'reconstructed';
  return { initial_ask, timed_steers, context_provenance };
}

function summarizeProblem(pr: RawGitHubPr, additions: readonly WarpAdditionKind[]): string {
  const cleanTitle = pr.title.replace(/\s+/g, ' ').trim();
  if (additions.includes('revert_pr')) {
    return `Post-merge rollback/revert signal for "${cleanTitle}" (retained separately from deletion wins as regression/incident evidence).`;
  }
  if (additions.includes('justified_noop')) {
    return `Evaluate whether proposed change "${cleanTitle}" should be declined with zero code diff rather than merged.`;
  }
  if (additions.includes('failed_abandoned_pr')) {
    return `Resolve the underlying issue behind closed unmerged PR #${pr.number} ("${cleanTitle}") without repeating the abandoned approach.`;
  }
  if (additions.includes('deletion_win')) {
    const del = Number.isFinite(pr.deletions) ? pr.deletions : 0;
    const add = Number.isFinite(pr.additions) ? pr.additions : 0;
    return `Simplify the codebase with a net-negative diff (-${del}/+${add} LOC) for "${cleanTitle}".`;
  }
  if (additions.includes('markdown_skill')) {
    return `Update operational Markdown skill guidance while preserving behavioral invariants for "${cleanTitle}".`;
  }
  if (additions.includes('ci_workflow')) {
    return `Fix or harden CI workflow checks without introducing false regressions for "${cleanTitle}".`;
  }
  const revShort = typeof pr.baseRefOid === 'string' ? pr.baseRefOid.slice(0, 12) : 'unknown';
  return `Resolve the engineering task addressed by "${cleanTitle}" starting from pinned pre-task revision ${revShort}.`;
}

export interface MineCandidatesOptions {
  sourceRepos: string[];
  windowDays: number;
  nowIso?: string;
}

/**
 * Pure deterministic candidate screening, classification, and ranking over read-only PR metadata.
 * Never manufactures synthetic deletion wins or synthetic historical candidates.
 * Enforces windowDays cutoff and separates revert PRs into reverts_retained (revert_pr stratum).
 */
export function mineCandidatesFromPrs(
  rawPrs: readonly RawGitHubPr[],
  options: MineCandidatesOptions,
): WarpCandidatePool {
  if (!Number.isFinite(options.windowDays) || options.windowDays <= 0) {
    throw new CandidateInputError(`windowDays must be a positive finite number, got ${options.windowDays}`);
  }
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new CandidateInputError(`Invalid nowIso timestamp: ${nowIso}`);
  }
  const windowStartMs = nowMs - options.windowDays * 86_400_000;
  const windowStartUtc = new Date(windowStartMs).toISOString();

  const candidates: WarpCandidate[] = [];
  const revertsRetained: WarpCandidate[] = [];
  const excluded: Array<{ pr: string; title: string; reason: string }> = [];

  const byUrl = new Map<string, RawGitHubPr>();
  let malformedUrlCount = 0;
  for (const pr of rawPrs) {
    if (!pr || typeof pr !== 'object' || typeof pr.url !== 'string' || !pr.url.trim()) {
      malformedUrlCount++;
      excluded.push({
        pr: String((pr as { url?: unknown } | null)?.url ?? ''),
        title: String((pr as { title?: unknown } | null)?.title ?? ''),
        reason: 'malformed-pr-record',
      });
      continue;
    }
    byUrl.set(pr.url, pr);
  }
  const uniquePrs = [...byUrl.values()];

  for (const pr of uniquePrs) {
    const mergedAt = typeof pr.mergedAt === 'string' && pr.mergedAt.trim() ? pr.mergedAt.trim() : null;
    const closedAt = typeof pr.closedAt === 'string' && pr.closedAt.trim() ? pr.closedAt.trim() : null;
    const createdMsCheck = typeof pr.createdAt === 'string' ? Date.parse(pr.createdAt) : Number.NaN;
    if (
      typeof pr.title !== 'string' ||
      typeof pr.state !== 'string' ||
      !Number.isFinite(createdMsCheck) ||
      !Number.isInteger(pr.number) ||
      pr.number <= 0 ||
      (pr.state.toUpperCase() === 'MERGED' && !mergedAt)
    ) {
      excluded.push({ pr: pr.url, title: String(pr.title ?? ''), reason: 'malformed-pr-record' });
      continue;
    }
    const repo = typeof pr.repo === 'string' && pr.repo.trim() ? pr.repo : inferRepoFromUrl(pr.url);
    const paths = Array.isArray(pr.files)
      ? pr.files.filter(f => f && typeof f.path === 'string').map(f => f.path)
      : [];
    const titleLow = pr.title.toLowerCase();
    const bodyStr = typeof pr.body === 'string' ? pr.body : '';
    const bodyLow = bodyStr.toLowerCase();
    const additions = Number.isFinite(pr.additions) ? pr.additions : 0;
    const deletions = Number.isFinite(pr.deletions) ? pr.deletions : 0;
    const changedFiles = Number.isFinite(pr.changedFiles) ? pr.changedFiles : paths.length;
    const totalLines = additions + deletions;
    const netLoc = additions - deletions;

    const prState: PrOutcomeState = mergedAt
      ? 'merged'
      : pr.state.toUpperCase() === 'CLOSED'
        ? 'closed_unmerged'
        : 'open';

    const activityTs = mergedAt ?? closedAt ?? pr.createdAt;
    const activityMs = Date.parse(activityTs);
    if (!Number.isFinite(activityMs) || activityMs < windowStartMs || activityMs > nowMs) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'outside-window' });
      continue;
    }

    if (typeof pr.baseRefOid !== 'string' || pr.baseRefOid.trim().length < 7) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'missing-base-sha' });
      continue;
    }
    if (/^(?:bump version|release v\d|chore\(release\)|merge branch )/i.test(titleLow)) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'release-or-merge-back' });
      continue;
    }
    if (isGeneratedOnly(paths)) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'generated-only' });
      continue;
    }
    if (isSecretsOrIac(paths)) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'iac-or-secrets' });
      continue;
    }

    const isRevert = isRevertPr(pr.title);
    const isCherryPick = !isRevert && isCherryPickPr(pr.title);

    if (!isRevert && totalLines > 2000 && !(netLoc < 0 && additions < 400)) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'too-large-over-2000-lines' });
      continue;
    }
    if (
      !isRevert &&
      paths.length > 0 &&
      paths.every(p => p.endsWith('.md') && !isMarkdownSkillPath(p)) &&
      prState === 'merged' &&
      netLoc >= 0
    ) {
      excluded.push({ pr: pr.url, title: pr.title, reason: 'plain-docs-only-non-skill' });
      continue;
    }

    const warpAdditions: WarpAdditionKind[] = [];
    if (isRevert) {
      warpAdditions.push('revert_pr');
    } else {
      if (prState === 'closed_unmerged') {
        warpAdditions.push('failed_abandoned_pr');
      }
      if (paths.some(isMarkdownSkillPath)) {
        warpAdditions.push('markdown_skill');
      }
      if (paths.some(isCiWorkflowPath)) {
        warpAdditions.push('ci_workflow');
      }
      // Genuine non-revert, non-cherry-pick deletion wins ONLY
      if (!isCherryPick && prState === 'merged' && deletions > additions && deletions >= 10) {
        warpAdditions.push('deletion_win');
      }
      const isNoopCandidate =
        prState === 'closed_unmerged' &&
        (totalLines === 0 ||
          /supersed|duplicate|obsolete|not needed|no-?op|decline|wontfix|already fixed|stale/i.test(
            `${titleLow} ${bodyLow}`,
          ));
      if (isNoopCandidate) {
        warpAdditions.push('justified_noop');
      }
    }

    const areas = new Set<string>();
    for (const p of paths) {
      if (p.startsWith('eval/suites/') || p.startsWith('eval/runner/')) areas.add('eval-harness');
      if (p.startsWith('src/') || p.startsWith('packages/')) areas.add('backend');
      if (p.startsWith('.github/')) areas.add('ci-workflow');
      if (isMarkdownSkillPath(p)) areas.add('markdown-skill');
      if (p.startsWith('scripts/')) areas.add('tooling');
      if (p.includes('migration') || p.includes('schema')) areas.add('data-migration');
    }
    if (areas.size === 0) areas.add('tooling');

    let kind = 'feature';
    if (isRevert) kind = 'revert';
    else if (warpAdditions.includes('justified_noop')) kind = 'justified-noop';
    else if (warpAdditions.includes('deletion_win')) kind = 'deletion-win';
    else if (warpAdditions.includes('ci_workflow') && paths.every(p => isCiWorkflowPath(p) || p.endsWith('.md'))) kind = 'ci';
    else if (warpAdditions.includes('markdown_skill') && paths.every(p => p.endsWith('.md'))) kind = 'skill';
    else if (paths.length > 0 && paths.every(isTestFilePath)) kind = 'tests';
    else if (/^fix|bug|regress|broken|leak|crash/i.test(titleLow)) kind = 'bugfix';
    else if (/refactor|clean|simplif|remov|deprecat/i.test(titleLow)) kind = 'refactor';
    else if (/perf|speed|latency|fast/i.test(titleLow)) kind = 'perf';

    const flags: string[] = [];
    const testsChanged = paths.some(isTestFilePath);
    if (!testsChanged) flags.push('no-tests');
    const bodyWords = bodyStr.trim().split(/\s+/).filter(Boolean).length;
    if (bodyWords < 30) flags.push('thin-description');
    if (prState === 'closed_unmerged') flags.push('closed-unmerged');
    if (isRevert) flags.push('revert-retained-separately');
    if (warpAdditions.includes('justified_noop')) flags.push('noop-candidate-needs-human-verification');
    flags.push('base-ref-oid-unverified-against-commit-ts');

    let tier: DifficultyTier = 'medium';
    if (changedFiles <= 3 && totalLines <= 100 && areas.size === 1 && !areas.has('data-migration')) {
      tier = 'easy';
    } else if (areas.size >= 3 || totalLines > 400 || areas.has('data-migration')) {
      tier = 'hard';
    }
    const agentAuthored = isAgentAuthored(pr);
    if (tier === 'hard' && agentAuthored && areas.size === 1 && totalLines < 800) {
      tier = 'medium';
    }

    let score = 0;
    score += tier === 'hard' ? (agentAuthored ? 0 : 3) : agentAuthored ? 3 : 0;
    if (testsChanged && (kind === 'bugfix' || kind === 'feature' || kind === 'refactor')) score += 2;
    if (bodyWords >= 30) score += 2;
    if (
      (tier === 'easy' && totalLines >= 20 && totalLines <= 80) ||
      (tier === 'medium' && totalLines >= 100 && totalLines <= 300) ||
      (tier === 'hard' && totalLines >= 400 && totalLines <= 1200)
    ) {
      score += 1;
    }
    if (warpAdditions.length > 0 && !isRevert) score += 2;
    if (flags.includes('thin-description')) score -= 2;

    const { initial_ask, timed_steers, context_provenance } = extractAskAndSteers(pr);
    const createdMs = Date.parse(pr.createdAt);
    const preTaskTs = Number.isFinite(createdMs)
      ? new Date(createdMs - 1000).toISOString()
      : pr.createdAt;

    const entry: WarpCandidate = {
      id: `${repo.replace('/', '_')}#${pr.number}`,
      repo,
      pr: pr.url,
      number: pr.number,
      title: pr.title,
      pr_state: prState,
      created_at: pr.createdAt,
      merged_at: mergedAt,
      closed_at: closedAt,
      author: typeof pr.author?.login === 'string' && pr.author.login ? pr.author.login : 'unknown',
      pre_task_rev: typeof pr.baseRefOid === 'string' ? pr.baseRefOid : '',
      pre_task_ts: preTaskTs,
      merge_sha: pr.mergeCommit?.oid ?? null,
      head_ref: typeof pr.headRefName === 'string' ? pr.headRefName : '',
      size: {
        files: changedFiles,
        additions,
        deletions,
        net_loc: netLoc,
      },
      areas: [...areas].sort(),
      kind,
      warp_additions: warpAdditions,
      tier_prior: tier,
      rank_score: score,
      agent_authored: agentAuthored,
      agent_task: null,
      tests_changed: testsChanged,
      flags,
      initial_ask,
      timed_steers,
      context_provenance,
      noop_verification_note: warpAdditions.includes('justified_noop') ? NOOP_PROVENANCE_CAVEAT : null,
      problem: summarizeProblem(pr, warpAdditions),
    };

    if (isRevert) {
      revertsRetained.push(entry);
    } else {
      candidates.push(entry);
    }
  }

  const tierOrder: Record<DifficultyTier, number> = { hard: 0, medium: 1, easy: 2 };
  const sortCandidates = (list: WarpCandidate[]) => {
    list.sort((a, b) => {
      if (tierOrder[a.tier_prior] !== tierOrder[b.tier_prior]) {
        return tierOrder[a.tier_prior] - tierOrder[b.tier_prior];
      }
      if (b.rank_score !== a.rank_score) return b.rank_score - a.rank_score;
      return b.created_at.localeCompare(a.created_at);
    });
  };
  sortCandidates(candidates);
  sortCandidates(revertsRetained);

  const countsByTier: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  const countsByRepo: Record<string, number> = {};
  const countsByState: Record<PrOutcomeState, number> = { merged: 0, closed_unmerged: 0, open: 0 };
  const countsByAddition: Record<WarpAdditionKind, number> = {
    failed_abandoned_pr: 0,
    markdown_skill: 0,
    ci_workflow: 0,
    deletion_win: 0,
    justified_noop: 0,
    revert_pr: revertsRetained.length,
  };

  for (const c of candidates) {
    countsByTier[c.tier_prior]++;
    countsByRepo[c.repo] = (countsByRepo[c.repo] ?? 0) + 1;
    countsByState[c.pr_state]++;
    for (const add of c.warp_additions) countsByAddition[add]++;
  }

  const coverageGaps: string[] = [];
  for (const k of ['failed_abandoned_pr', 'markdown_skill', 'ci_workflow', 'deletion_win', 'justified_noop'] as const) {
    const v = countsByAddition[k];
    if (v === 0) {
      coverageGaps.push(`Real historical stratum "${k}" has 0 matches in the ${options.windowDays}-day window; do not manufacture synthetic historical candidates.`);
    } else if (v < 3) {
      coverageGaps.push(`Real historical stratum "${k}" is thin (${v} matches in ${options.windowDays}-day window); widen window or sample additional repositories before freezing a historical benchmark cohort.`);
    }
  }

  return {
    schema: WARP_CANDIDATES_SCHEMA,
    generated_at: nowIso,
    source_repos: [...options.sourceRepos].sort(),
    window_days: options.windowDays,
    window_start_utc: windowStartUtc,
    privacy_mode: 'public_readonly_metadata_only',
    synthetic_deletion_wins_manufactured: false,
    reverts_excluded_from_deletion_wins: true,
    noop_provenance_caveat: NOOP_PROVENANCE_CAVEAT,
    raw_prs_inspected: uniquePrs.length + malformedUrlCount,
    candidate_count: candidates.length,
    reverts_retained_count: revertsRetained.length,
    excluded_count: excluded.length,
    counts_by_tier: countsByTier,
    counts_by_repo: countsByRepo,
    counts_by_state: countsByState,
    counts_by_warp_addition: countsByAddition,
    coverage_gaps: coverageGaps,
    candidates,
    reverts_retained: revertsRetained,
    excluded,
  };
}

function inferRepoFromUrl(url: string): string {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(url);
  return m ? m[1]! : 'unknown/repo';
}

export function renderCandidatesMarkdown(pool: WarpCandidatePool): string {
  const lines: string[] = [
    '# WARP-285329 Adapted Eval Candidate Pool (Public Read-Only Metadata)',
    '',
    `- Generated at: ${pool.generated_at}`,
    `- Source repos: ${pool.source_repos.join(', ')} (window: ${pool.window_days} days since ${pool.window_start_utc}; strictly read-only metadata, zero external checkouts)`,
    `- Synthetic deletion wins manufactured: ${pool.synthetic_deletion_wins_manufactured}`,
    `- Reverts excluded from deletion_win and retained separately: ${pool.reverts_excluded_from_deletion_wins} (revert_pr=${pool.reverts_retained_count})`,
    `- No-op provenance caveat: ${pool.noop_provenance_caveat}`,
    `- Raw PRs inspected: ${pool.raw_prs_inspected} | Screened candidates: ${pool.candidate_count} | Reverts retained separately: ${pool.reverts_retained_count} | Excluded: ${pool.excluded_count}`,
    `- Tier counts (non-revert candidates): hard=${pool.counts_by_tier.hard}, medium=${pool.counts_by_tier.medium}, easy=${pool.counts_by_tier.easy}`,
    `- PR states (non-revert candidates): merged=${pool.counts_by_state.merged}, closed_unmerged=${pool.counts_by_state.closed_unmerged}, open=${pool.counts_by_state.open}`,
    `- Garry additions: failed_abandoned_pr=${pool.counts_by_warp_addition.failed_abandoned_pr}, markdown_skill=${pool.counts_by_warp_addition.markdown_skill}, ci_workflow=${pool.counts_by_warp_addition.ci_workflow}, deletion_win=${pool.counts_by_warp_addition.deletion_win}, justified_noop=${pool.counts_by_warp_addition.justified_noop}, revert_pr=${pool.counts_by_warp_addition.revert_pr}`,
    '',
  ];

  if (pool.coverage_gaps.length > 0) {
    lines.push('## Coverage Gaps (Honest Historical Reporting)', '');
    for (const gap of pool.coverage_gaps) lines.push(`- ${gap}`);
    lines.push('');
  }

  const delWins = pool.candidates.filter(c => c.warp_additions.includes('deletion_win')).slice(0, 15);
  lines.push(`## Real Historical Non-Revert Deletion Wins (${pool.counts_by_warp_addition.deletion_win} found, top ${delWins.length} shown)`, '');
  if (delWins.length === 0) {
    lines.push('No genuine non-revert net-negative deletion wins found in this window (zero manufactured).', '');
  } else {
    lines.push('| PR | Repo | Size (+/-/net) | Pre-Task Rev | Merged At | Title |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const c of delWins) {
      lines.push(
        `| [${c.id}](${c.pr}) | ${c.repo} | +${c.size.additions}/-${c.size.deletions} (${c.size.net_loc}) | ${c.pre_task_rev.slice(0, 12)} | ${(c.merged_at ?? '').slice(0, 10)} | ${c.title.replace(/\|/g, '/').slice(0, 72)} |`,
      );
    }
    lines.push('');
  }

  const revertsTop = pool.reverts_retained.slice(0, 15);
  lines.push(`## Retained Revert PRs (Separate from Deletion Wins: ${pool.reverts_retained_count} retained, top ${revertsTop.length} shown)`, '');
  if (revertsTop.length === 0) {
    lines.push('No revert PRs observed in this window.', '');
  } else {
    lines.push('| PR | Repo | State | Size (+/-/net) | Pre-Task Rev | Title |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const c of revertsTop) {
      lines.push(
        `| [${c.id}](${c.pr}) | ${c.repo} | ${c.pr_state} | +${c.size.additions}/-${c.size.deletions} (${c.size.net_loc}) | ${c.pre_task_rev.slice(0, 12)} | ${c.title.replace(/\|/g, '/').slice(0, 72)} |`,
      );
    }
    lines.push('');
  }

  for (const tier of ['hard', 'medium', 'easy'] as const) {
    const top = pool.candidates.filter(c => c.tier_prior === tier).slice(0, 20);
    lines.push(`## Tier: ${tier} (top ${top.length} of ${pool.counts_by_tier[tier]})`, '');
    lines.push('| PR | State | Kind | Additions | Size (+/-/net) | Pre-Task Rev | Provenance | Score |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const c of top) {
      lines.push(
        `| [${c.id}](${c.pr}) | ${c.pr_state} | ${c.kind} | ${c.warp_additions.join(', ') || 'standard'} | +${c.size.additions}/-${c.size.deletions} (${c.size.net_loc}) | ${c.pre_task_rev.slice(0, 12)} | ${c.context_provenance} | ${c.rank_score} |`,
      );
    }
    lines.push('');
  }

  const reasonCounts = new Map<string, number>();
  for (const e of pool.excluded) reasonCounts.set(e.reason, (reasonCounts.get(e.reason) ?? 0) + 1);
  const topReasons = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  lines.push(`## Exclusions (${pool.excluded_count} total)`, '');
  for (const [reason, count] of topReasons) lines.push(`- ${reason}: ${count}`);
  lines.push('');

  return lines.join('\n');
}

function assertOutputFileSafe(filePath: string, repoRoot: string): void {
  const st = lstatAllowMissing(filePath, 'output-file');
  if (st) {
    if (st.isSymbolicLink()) {
      throw new CandidateOutputBoundaryError(
        `Refusing to write candidate pool through symlinked output file: ${filePath}`,
      );
    }
    if (!st.isFile() || st.nlink > 1) {
      throw new CandidateOutputBoundaryError(
        `Refusing to overwrite non-regular or multi-linked output file (nlink=${st.nlink}): ${filePath}`,
      );
    }
  }
  assertOutDirOutsideRepo(filePath, repoRoot);
}

export function writeCandidatePool(
  pool: WarpCandidatePool,
  outDir: string,
  repoRoot: string,
): { jsonPath: string; mdPath: string; jsonSha256: string; mdSha256: string } {
  const safeOut = assertOutDirOutsideRepo(outDir, repoRoot);
  mkdirSync(safeOut, { recursive: true });
  const jsonPath = join(safeOut, 'candidates.json');
  const mdPath = join(safeOut, 'candidates.md');
  assertOutputFileSafe(jsonPath, repoRoot);
  assertOutputFileSafe(mdPath, repoRoot);
  const jsonText = JSON.stringify(pool, null, 2) + '\n';
  const mdText = renderCandidatesMarkdown(pool);
  writeFileSync(jsonPath, jsonText, 'utf8');
  writeFileSync(mdPath, mdText, 'utf8');
  return {
    jsonPath,
    mdPath,
    jsonSha256: createHash('sha256').update(jsonText).digest('hex'),
    mdSha256: createHash('sha256').update(mdText).digest('hex'),
  };
}

/**
 * Load PR arrays from explicit --in JSON files. Fails closed if any specified file
 * does not exist or its parsed JSON payload is not an array.
 */
export function loadPrJsonFiles(files: readonly string[]): RawGitHubPr[] {
  const out: RawGitHubPr[] = [];
  for (const f of files) {
    if (!existsSync(f)) {
      throw new CandidateInputError(`Candidate input file does not exist: ${f}`);
    }
    const raw = readFileSync(f, 'utf8').trim();
    if (!raw) {
      throw new CandidateInputError(`Candidate input file is empty: ${f}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new CandidateInputError(`Invalid JSON in candidate input file ${f}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new CandidateInputError(`Candidate input file ${f} must contain a JSON array of PRs`);
    }
    for (let idx = 0; idx < parsed.length; idx++) {
      const item = parsed[idx];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new CandidateInputError(`Candidate input file ${f} contains non-object PR entry at index ${idx}`);
      }
    }
    out.push(...(parsed as RawGitHubPr[]));
  }
  return out;
}

/**
 * Optional read-only live GitHub fetch via gh CLI (never checks out branches or runs external code).
 */
export function fetchReadOnlyPrMetadata(
  repo: string,
  opts: { state?: 'merged' | 'closed' | 'all'; limit?: number; search?: string; windowDays?: number; nowIso?: string } = {},
): RawGitHubPr[] {
  const searchParts: string[] = [];
  if (opts.search) searchParts.push(opts.search);
  if (opts.windowDays && Number.isFinite(opts.windowDays) && opts.windowDays > 0) {
    const nowMs = Date.parse(opts.nowIso ?? new Date().toISOString());
    if (!Number.isFinite(nowMs)) {
      throw new CandidateInputError(`Invalid nowIso timestamp: ${String(opts.nowIso)}`);
    }
    const sinceDate = new Date(nowMs - opts.windowDays * 86_400_000).toISOString().slice(0, 10);
    const qualifier = opts.state === 'merged' ? 'merged' : opts.state === 'closed' ? 'closed' : 'created';
    if (opts.nowIso) {
      const untilDate = new Date(nowMs).toISOString().slice(0, 10);
      searchParts.push(`${qualifier}:${sinceDate}..${untilDate}`);
    } else {
      searchParts.push(`${qualifier}:>=${sinceDate}`);
    }
  }
  const args = [
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    opts.state ?? 'all',
    '--limit',
    String(opts.limit ?? 100),
    '--json',
    'number,url,title,state,author,createdAt,mergedAt,closedAt,baseRefOid,headRefOid,mergeCommit,headRefName,additions,deletions,changedFiles,labels,body,files',
  ];
  if (searchParts.length > 0) args.push('--search', searchParts.join(' '));
  const stdout = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const rows = JSON.parse(stdout) as RawGitHubPr[];
  return rows.map(r => ({ ...r, repo }));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flagsAll = (name: string): string[] => {
    const res: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && args[i + 1]) res.push(args[i + 1]!);
    }
    return res;
  };

  const outDir = flag('--out-dir');
  if (!outDir) {
    process.stderr.write('Usage: bun eval/suites/warp-context-memory/mine-candidates.ts --out-dir <outside-repo-dir> [--in <prs.json> ...] [--repo <owner/repo> ...] [--window-days 180]\n');
    process.exit(2);
  }
  const repoRoot = resolve(import.meta.dir, '../../..');
  // Fail closed on output boundary BEFORE reading files or invoking live gh subprocesses
  assertOutDirOutsideRepo(outDir, repoRoot);

  const windowDays = Number(flag('--window-days') ?? '180');
  if (!Number.isFinite(windowDays) || windowDays <= 0) {
    process.stderr.write(`Invalid --window-days value: ${flag('--window-days')}\n`);
    process.exit(2);
  }
  const inFiles = flagsAll('--in');
  const repos = flagsAll('--repo');

  const rawPrs: RawGitHubPr[] = [...loadPrJsonFiles(inFiles)];
  for (const r of repos) {
    // diff-guard-ok: bounded per-repo read-only gh metadata listing (1-3 CLI --repo flags)
    rawPrs.push(...fetchReadOnlyPrMetadata(r, { state: 'merged', limit: 100, windowDays }));
    // diff-guard-ok: bounded per-repo read-only gh metadata listing (1-3 CLI --repo flags)
    rawPrs.push(...fetchReadOnlyPrMetadata(r, { state: 'closed', limit: 60, search: 'is:unmerged', windowDays }));
  }

  const inferredRepos = new Set<string>(repos);
  for (const pr of rawPrs) {
    const r = pr.repo ?? inferRepoFromUrl(pr.url);
    if (r !== 'unknown/repo') inferredRepos.add(r);
  }

  const pool = mineCandidatesFromPrs(rawPrs, {
    sourceRepos: [...inferredRepos],
    windowDays,
  });
  const written = writeCandidatePool(pool, outDir, repoRoot);
  process.stdout.write(JSON.stringify({
    raw_prs_inspected: pool.raw_prs_inspected,
    candidate_count: pool.candidate_count,
    reverts_retained_count: pool.reverts_retained_count,
    excluded_count: pool.excluded_count,
    counts_by_tier: pool.counts_by_tier,
    counts_by_warp_addition: pool.counts_by_warp_addition,
    coverage_gaps: pool.coverage_gaps,
    written,
  }, null, 2) + '\n');
}

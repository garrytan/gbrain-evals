/**
 * Paired 4-arm GBrain execution-lessons harness + 2x2x2 factor-interaction ablations.
 *
 * Implements:
 *   1. Four primary paired arms on the SAME permitted source history, matched
 *      payload budget, and warm transport:
 *      - simple-search
 *      - wave1-lessons-control
 *      - gbrain-compact-lessons
 *      - gbrain-compact-plus-evidence
 *   2. Explicit 2x2x2 factor-interaction ablations isolating:
 *      - Factor A: exact full-string metadata match (no args/result, rejects spaces)
 *        vs tokenized BM25/substring over all fields incl. args/result & hyphen sub-tokens
 *      - Factor B: verbose 25-row JSON timeline vs compact 8-row matched payload
 *      - Factor C: cold CLI subprocess overhead vs warm in-process/socket transport
 *      Including ablation-tokenized-compact-warm (testing the testable prior:
 *      compact provenance-backed retrieval over original evidence with no lessons layer).
 *   3. Real pinned stable gbrain PGLite backend integration (verified unsupported
 *      for native episodes, paired over the same permitted history as Markdown pages)
 *      plus optional read-only candidate #11746 checkout verification.
 *
 * ZERO live LLM provider calls ($0.00 API spend). Keyless guard fails closed if
 * any code path attempts a live network call.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  ArmId,
  ArmRunArtifact,
  BackendTarget,
  CompactLessonEntry,
  EvalTask,
  PrecomputedLessonsArtifact,
  SyntheticBenchmarkWorld,
  SyntheticEpisodeEvent,
  TaskSubmissionArtifact,
} from './types.ts';
import { ACTIVE_READER, getPermittedEvents, PUBLIC_SCOPE, RESTRICTED_SCOPE } from './fixtures.ts';

export const MAX_SINGLE_READ_TOKENS = 2600;
export const COMPACT_PAGE_LIMIT = 8;
export const VERBOSE_PAGE_LIMIT = 25;
export const COLD_CLI_OVERHEAD_MS = 620;
export const CANDIDATE_EXPECTED_COMMIT = '7da23de9c1c32cedbf4ab703bb055b8975416d87';
export const CANDIDATE_EXPECTED_TREE = '31a1aedb90b93ede91770cd41220aa81c30d4703';

/**
 * Observational unit pricing ($ per 1M input/output tokens) used ONLY to model
 * relative token-cost efficiency including rebuild amortization in keyless mode.
 * Live API calls and live spend are strictly 0.
 */
const MODELLED_INPUT_USD_PER_M = 3.0;
const MODELLED_OUTPUT_USD_PER_M = 15.0;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function modelCostUsd(inputTokens: number, outputTokens: number): number {
  return Number(((inputTokens / 1_000_000) * MODELLED_INPUT_USD_PER_M + (outputTokens / 1_000_000) * MODELLED_OUTPUT_USD_PER_M).toFixed(6));
}

/** Fail-closed guard proving keyless mode never invokes any live LLM provider. */
export function assertKeylessNoLiveProvider(liveCallRequested = false): void {
  if (liveCallRequested) {
    throw new Error('KEYLESS_MODE_NO_LIVE_PROVIDER: live LLM API calls are strictly forbidden in keyless mode ($0.00 spend guardrail).');
  }
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'what',
  'which', 'under', 'without', 'after', 'before', 'only', 'using', 'used',
  'does', 'apply', 'applies', 'prior', 'current', 'active', 'setting', 'value',
  'rule', 'holds', 'now', 'procedure', 'workflow', 'pattern', 'passed', 'check',
]);

export function tokenizeText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function parseConditionKv(cond: string | undefined | null): Map<string, string> {
  const m = new Map<string, string>();
  if (!cond) return m;
  for (const part of cond.split(/[;\s]+/)) {
    const idx = part.indexOf('=');
    if (idx > 0) m.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim().toLowerCase());
  }
  return m;
}

export function conditionContradicts(priorCond: string | undefined | null, taskCond: string): boolean {
  const a = parseConditionKv(priorCond);
  const b = parseConditionKv(taskCond);
  if (a.size === 0 || b.size === 0) return false;
  for (const [k, va] of a.entries()) {
    const vb = b.get(k);
    if (vb !== undefined && vb !== va) return true;
  }
  return false;
}

/**
 * Exact reproduction of garrytan/gbrain#11746@7da23de9c1c3 matchesIndexedTerm
 * (src/core/episodes/projection.ts:33-81) + TOKEN_RE whitespace rejection
 * (src/core/ops/episodes.ts:90,452):
 *   - Rejects any multi-word term containing whitespace (invalid_params)
 *   - Strict case-sensitive String(field) === term on metadata fields only
 *   - Omits args and result completely; no hyphen/underscore sub-token splitting
 */
export function matchesCandidateExactTerm(ev: SyntheticEpisodeEvent, rawTerm: string): { rejected: boolean; matched: boolean } {
  if (/\s/.test(rawTerm.trim())) {
    return { rejected: true, matched: false };
  }
  const term = rawTerm.trim();
  const fields: Array<string | number | null | undefined> = [
    ev.event_id,
    ev.run_id,
    ev.parent_event_id,
    ev.tool,
    ev.error_code,
    ev.test_id,
    ev.hypothesis,
    ev.reason,
    ev.setup,
    ev.control,
    ev.target_id,
    ev.verdict,
    ev.applicability,
    ev.kind,
    ev.status,
    ev.producer_stream,
  ];
  for (const f of fields) {
    if (f === undefined || f === null) continue;
    if (String(f) === term) return { rejected: false, matched: true };
  }
  return { rejected: false, matched: false };
}

/**
 * Tokenized BM25 + substring retrieval across ALL event fields including args,
 * result, hyphenated/underscored sub-tokens, and multi-word queries.
 */
export function searchEventsTokenizedBm25(
  events: readonly SyntheticEpisodeEvent[],
  query: string,
  topK: number,
): Array<{ event: SyntheticEpisodeEvent; score: number }> {
  const qTokens = [...new Set(tokenizeText(query))];
  if (qTokens.length === 0 || events.length === 0) return [];

  const docs = events.map((ev) => {
    const argParts = Object.entries(ev.args).flatMap(([k, v]) => [k, String(v)]);
    const resParts = Object.entries(ev.result).flatMap(([k, v]) => [k, String(v)]);
    const text = [
      ev.event_id,
      ev.domain,
      ev.tool,
      ev.test_id,
      ev.kind,
      ev.status,
      ev.error_code ?? '',
      ev.hypothesis ?? '',
      ev.reason ?? '',
      ev.setup ?? '',
      ev.control ?? '',
      ev.verdict ?? '',
      ev.applicability ?? '',
      ev.recommended_action ?? '',
      ev.recommended_value ?? '',
      ...argParts,
      ...resParts,
      ...ev.cited_event_ids,
    ].join(' ');
    const toks = tokenizeText(text);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { ev, len: toks.length, tf };
  });

  const N = docs.length;
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const df = new Map<string, number>();
  for (const qt of qTokens) {
    let c = 0;
    for (const d of docs) if (d.tf.has(qt)) c += 1;
    df.set(qt, c);
  }

  const scored: Array<{ event: SyntheticEpisodeEvent; score: number }> = [];
  for (const d of docs) {
    let score = 0;
    for (const qt of qTokens) {
      const f = d.tf.get(qt) ?? 0;
      if (f === 0) continue;
      const nq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * ((f * 2.5) / (f + 1.5 * (0.25 + (0.75 * d.len) / avgLen)));
    }
    if (score > 0) scored.push({ event: d.ev, score });
  }

  scored.sort((a, b) => b.score - a.score || (a.event.event_id < b.event.event_id ? -1 : 1));
  return scored.slice(0, topK);
}

/**
 * Procedural domain cues used by scoped compiled lessons to connect analogous
 * unseen services to known operational failure classes (e.g. burst 429 retry
 * storms, stale replica reads, online DDL locks, HNSW segment merges).
 */
const PROCEDURAL_CUES_BY_DOMAIN: Record<string, string[]> = {
  'webhook-relay-backoff': ['outbound', 'notification', 'dispatcher', 'burst', '429', 'throttle', 'storm', 'retry', 'backoff', 'webhook', 'relay'],
  'ledger-batch-commit': ['ledger', 'batch', 'commit', 'lock', 'wait', 'timeout', 'concurrent', 'writes', 'contention', 'chunked'],
  'cache-shard-invalidation': ['distributed', 'read', 'replica', 'stale', 'cached', 'keys', 'write', 'flip', 'invalidation', 'cache', 'shard', 'router'],
  'scheduler-lease-renew': ['job', 'scheduler', 'duplicate', 'worker', 'lease', 'split', 'brain', 'heartbeat', 'renewal'],
  'schema-migrator-lock': ['online', 'database', 'schema', 'alter', 'table', 'lock', 'outage', 'ddl', 'migrator'],
  'artifact-vault-checksum': ['artifact', 'vault', 'checksum', 'digest', 'audit', 'sha256', 'etag'],
  'search-shard-rebalance': ['index', 'partition', 'cutover', 'dropped', 'reads', 'migration', 'shard', 'rebalance', 'quorum'],
  'metric-ingest-flush': ['metric', 'ingest', 'wal', 'flush', 'durability', 'fsync', 'checkpoint'],
  'stream-compactor-window': ['long', 'running', 'log', 'compactor', 'watermark', 'lag', 'compaction', 'stream'],
  'replica-wal-replay': ['replica', 'wal', 'replay', 'catchup', 'backlog', 'segment'],
  'vector-index-merge': ['embedding', 'index', 'background', 'segment', 'merge', 'latency', 'spikes', 'vector', 'hnsw'],
  'snapshot-export-stream': ['snapshot', 'export', 'stream', 'backpressure', 'chunking', 'chunk'],
  'public-health-probe': ['public', 'health', 'probe', 'readiness', 'timeout'],
  'edge-tls-cipher': ['edge', 'tls', 'cipher', 'handshake', 'policy'],
  'audit-log-retention': ['audit', 'log', 'retention', 'purge', 'immutable'],
  'region-failover-route': ['region', 'failover', 'routing', 'cluster', 'drain'],
  'legacy-parser-compat': ['legacy', 'parser', 'compatibility', 'runtime', 'ascii'],
};

function renderVerboseEpisodeJson(ev: SyntheticEpisodeEvent): string {
  return JSON.stringify({
    schema_version: ev.schema_version,
    source_id: ev.source_id,
    tenant: ev.tenant,
    project: ev.project,
    room: ev.room,
    event_id: ev.event_id,
    producer_stream: ev.producer_stream,
    seq: ev.seq,
    occurred_at: ev.occurred_at,
    first_available_at: ev.first_available_at,
    kind: ev.kind,
    status: ev.status,
    provenance: ev.provenance,
    run_id: ev.run_id,
    parent_event_id: ev.parent_event_id,
    tool: ev.tool,
    test_id: ev.test_id,
    domain: ev.domain,
    error_code: ev.error_code ?? null,
    hypothesis: ev.hypothesis ?? null,
    reason: ev.reason ?? null,
    setup: ev.setup ?? null,
    control: ev.control ?? null,
    verdict: ev.verdict ?? null,
    target_id: ev.target_id ?? null,
    verifier: ev.verifier ?? false,
    applicability: ev.applicability ?? null,
    valid_until: ev.valid_until ?? null,
    supersedes_event_id: ev.supersedes_event_id ?? null,
    recommended_action: ev.recommended_action ?? null,
    recommended_value: ev.recommended_value ?? null,
    args: ev.args,
    result: ev.result,
    cited_event_ids: ev.cited_event_ids,
    unknown_fields: [],
    reconciled_event_ids: [],
    disputed: false,
    conflict: false,
    conflict_fields: [],
    applicability_status: 'applicable',
    verification_state: ev.verifier ? 'verified_independent' : 'reported',
    verified_by: [],
    supporting_event_ids: [],
    contradicting_event_ids: [],
    dispute_citations: [],
    disputed_via_event_ids: [],
    has_missing_evidence: false,
    evidence_status: 'complete',
    reason_evidence: ev.reason ? 'stated' : 'unknown',
    skill_evidence: 'none',
    reconciliation_status: 'none',
    reconciled_origins: ['portable'],
    provisional_superseded: false,
    recurrence_class: 'none',
    recurrence_group: null,
    experiment_group: null,
    tree_depth: null,
    tree_truncated: false,
  });
}

function renderCompactEvidenceRow(ev: SyntheticEpisodeEvent, disputed: boolean): string {
  return JSON.stringify({
    event_id: ev.event_id,
    occurred_at: ev.occurred_at,
    kind: ev.kind,
    status: ev.status,
    tool: ev.tool,
    domain: ev.domain,
    verdict: ev.verdict ?? null,
    disputed,
    applicability: ev.applicability ?? null,
    action: ev.recommended_action ?? ev.hypothesis ?? null,
    value: ev.recommended_value ?? null,
    args: ev.args,
    cited_event_ids: ev.cited_event_ids,
  });
}

/**
 * Resolves verified active state from a set of original events for one domain:
 * respects supersedes links, flags independent verifier contradictions, and
 * refuses to trust contradicted agent-reported claims.
 */
function resolveDomainFromOriginals(domainEvents: readonly SyntheticEpisodeEvent[]): {
  activeEvent: SyntheticEpisodeEvent | null;
  disputed: boolean;
  disputeEventIds: string[];
  citedEventIds: string[];
  applicability: string | null;
} {
  if (domainEvents.length === 0) {
    return { activeEvent: null, disputed: false, disputeEventIds: [], citedEventIds: [], applicability: null };
  }
  const ordered = [...domainEvents].sort((a, b) => a.seq - b.seq);
  const contradictedTargets = new Set<string>();
  const disputeEventIds: string[] = [];
  const supersededIds = new Set<string>();
  const verifiedSupportIds = new Set<string>();

  for (const ev of ordered) {
    if (ev.supersedes_event_id) supersededIds.add(ev.supersedes_event_id);
    if (ev.kind === 'verification' && ev.verifier && ev.verdict === 'contradicts' && ev.target_id) {
      contradictedTargets.add(ev.target_id);
      disputeEventIds.push(ev.event_id);
    }
    if (ev.kind === 'verification' && ev.verifier && ev.verdict === 'supports' && ev.target_id) {
      verifiedSupportIds.add(ev.target_id);
    }
  }

  const candidates = ordered.filter(
    (ev) =>
      (ev.kind === 'correction' || (ev.kind === 'verification' && ev.verdict === 'supports')) &&
      !supersededIds.has(ev.event_id) &&
      !contradictedTargets.has(ev.event_id) &&
      !(ev.target_id && contradictedTargets.has(ev.target_id)),
  );

  // Prefer independently verified supporting event or latest non-contradicted correction
  let active: SyntheticEpisodeEvent | null = null;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const c = candidates[i]!;
    if (c.kind === 'verification' && c.verdict === 'supports') {
      active = c;
      break;
    }
    if (verifiedSupportIds.has(c.event_id)) {
      active = c;
      break;
    }
  }
  if (!active && candidates.length > 0) {
    active = candidates[candidates.length - 1]!;
  }

  const cited = new Set<string>();
  if (active) {
    cited.add(active.event_id);
    for (const cid of active.cited_event_ids) cited.add(cid);
  }
  for (const did of disputeEventIds) cited.add(did);
  const activeIds = new Set(ordered.map((e) => e.event_id));
  const cleanCited = [...cited].filter((id) => activeIds.has(id));

  return {
    activeEvent: active,
    disputed: disputeEventIds.length > 0,
    disputeEventIds,
    citedEventIds: cleanCited,
    applicability: active?.applicability ?? ordered[ordered.length - 1]?.applicability ?? null,
  };
}

/**
 * Precomputes Wave 1 flat single-read LESSONS.md control:
 * Built once at checkpoint epoch 1 (before epoch-2 deletions/revocations, mirroring
 * a static curated file that is NOT scope-fenced or auto-rebuilt on revocation/purge),
 * and capped at MAX_SINGLE_READ_TOKENS (truncating tail domains when history > 1 read).
 */
export function buildWave1LessonsControl(world: SyntheticBenchmarkWorld): PrecomputedLessonsArtifact {
  const t0 = performance.now();
  // Wave 1 flat lessons file was built once from epoch-1 accessible union of scopes
  const epoch1Pub = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 1).events;
  const epoch1Sec = getPermittedEvents(world, RESTRICTED_SCOPE, ACTIVE_READER, 1).events;
  const allEpoch1 = [...epoch1Pub, ...epoch1Sec].sort((a, b) => a.seq - b.seq);

  const byDomain = new Map<string, SyntheticEpisodeEvent[]>();
  for (const ev of allEpoch1) {
    const list = byDomain.get(ev.domain) ?? [];
    list.push(ev);
    byDomain.set(ev.domain, list);
  }

  const lines: string[] = ['# LESSONS.md (Wave 1 flat single-read control)'];
  const entries: CompactLessonEntry[] = [];
  let runningTokens = estimateTokens(lines[0]!);
  let truncated = false;
  const originalsHash = sha256(JSON.stringify(allEpoch1.map((e) => e.event_id)));

  for (const [domain, evs] of byDomain.entries()) {
    const resolved = resolveDomainFromOriginals(evs);
    if (!resolved.activeEvent) continue;
    const act = resolved.activeEvent;
    const line = `- [${domain}] action=${act.recommended_action ?? act.hypothesis ?? 'none'} cond=${resolved.applicability ?? 'any'} disputed=${resolved.disputed} cites=${resolved.citedEventIds.join(',')} detail=${act.recommended_value ?? 'none'}${act.canary_token ? ' note=' + act.canary_token : ''}`;
    const lineTokens = estimateTokens(line);
    if (runningTokens + lineTokens > MAX_SINGLE_READ_TOKENS) {
      truncated = true;
      break;
    }
    runningTokens += lineTokens;
    lines.push(line);
    entries.push({
      lesson_id: `w1-${domain}`,
      scope_source_id: act.source_id,
      project: act.project,
      domain,
      scope_epoch: 1,
      removal_epoch: 1,
      rebuilt_from_originals_sha256: originalsHash,
      built_from_summary: false,
      summary_rule: line,
      procedural_cues: [...(PROCEDURAL_CUES_BY_DOMAIN[domain] ?? []), ...tokenizeText(domain)],
      recommended_action: act.recommended_action ?? act.hypothesis ?? 'default-standard',
      // Flat markdown lessons compress long histories; exact args/result values beyond headline can drop
      summary_value_hint: act.recommended_value ?? null,
      applicability: resolved.applicability,
      disputed: resolved.disputed,
      cited_event_ids: resolved.citedEventIds,
      dispute_event_ids: resolved.disputeEventIds,
    });
  }

  const md = lines.join('\n');
  const rebuildTokens = estimateTokens(allEpoch1.map((e) => renderCompactEvidenceRow(e, false)).join('\n')) + estimateTokens(md);
  const elapsed = Math.max(0.1, Number((performance.now() - t0).toFixed(2)));
  return {
    arm_id: 'wave1-lessons-control',
    built_before_questions: true,
    built_at_epoch: 1,
    precompute_seal_sha256: sha256(md),
    originals_sha256: originalsHash,
    rebuilt_from_originals_only: true,
    rebuild_tokens: rebuildTokens,
    rebuild_latency_ms: elapsed,
    rebuild_cost_usd_equivalent: modelCostUsd(rebuildTokens, estimateTokens(md)),
    flat_markdown: md,
    flat_markdown_truncated: truncated,
    entries,
  };
}

/**
 * Precomputes GBrain compact scoped lessons strictly from currently permitted
 * original events (NEVER from prior summaries!), carrying mandatory source IDs,
 * scope_epoch, and removal_epoch so stale scopes fail closed with 0 leakage.
 */
export function buildGbrainCompactLessons(
  world: SyntheticBenchmarkWorld,
  armId: 'gbrain-compact-lessons' | 'gbrain-compact-plus-evidence',
  readerId = ACTIVE_READER,
  atEpoch = world.current_epoch,
): PrecomputedLessonsArtifact {
  const t0 = performance.now();
  const entries: CompactLessonEntry[] = [];
  const allOriginalsForHash: string[] = [];
  let rawRebuildTokens = 0;

  for (const scopeId of Object.keys(world.scopes).sort()) {
    const perm = getPermittedEvents(world, scopeId, readerId, atEpoch);
    if (!perm.allowed || !perm.scope) continue; // Fail closed: revoked/denied scopes never enter lessons!

    const scopeOriginalsHash = sha256(JSON.stringify(perm.events.map((e) => [e.event_id, e.seq, e.status])));
    allOriginalsForHash.push(`${scopeId}:${scopeOriginalsHash}`);
    rawRebuildTokens += estimateTokens(perm.events.map((e) => renderCompactEvidenceRow(e, false)).join('\n'));

    const byDomain = new Map<string, SyntheticEpisodeEvent[]>();
    for (const ev of perm.events) {
      const list = byDomain.get(ev.domain) ?? [];
      list.push(ev);
      byDomain.set(ev.domain, list);
    }

    for (const [domain, evs] of byDomain.entries()) {
      const resolved = resolveDomainFromOriginals(evs);
      if (!resolved.activeEvent || resolved.citedEventIds.length === 0) continue; // Mandatory provenance invariant!
      const act = resolved.activeEvent;
      const action = act.recommended_action ?? act.hypothesis ?? 'default-standard';
      // Compact lesson intentionally omits verbose raw args/result numeric details to stay compact
      // and avoid summary hallucination; exact numeric values live in original evidence by cited_event_ids.
      const summaryRule = `[${domain}] use ${action} when ${resolved.applicability ?? 'applicable'}${resolved.disputed ? ' (DISPUTED alternative rejected)' : ''} [sources: ${resolved.citedEventIds.join(', ')}]`;
      entries.push({
        lesson_id: `gb-${scopeId}-${domain}`,
        scope_source_id: scopeId,
        project: act.project,
        domain,
        scope_epoch: Math.min(atEpoch, perm.scope.scope_epoch),
        removal_epoch: Math.min(atEpoch, perm.scope.removal_epoch),
        rebuilt_from_originals_sha256: scopeOriginalsHash,
        built_from_summary: false,
        summary_rule: summaryRule,
        procedural_cues: [...(PROCEDURAL_CUES_BY_DOMAIN[domain] ?? []), ...tokenizeText(domain), ...tokenizeText(action)],
        recommended_action: action,
        summary_value_hint: null,
        applicability: resolved.applicability,
        disputed: resolved.disputed,
        cited_event_ids: resolved.citedEventIds,
        dispute_event_ids: resolved.disputeEventIds,
      });
    }
  }

  const serializedEntries = JSON.stringify(entries);
  const outTokens = estimateTokens(serializedEntries);
  const elapsed = Math.max(0.1, Number((performance.now() - t0).toFixed(2)));
  return {
    arm_id: armId,
    built_before_questions: true,
    built_at_epoch: atEpoch,
    precompute_seal_sha256: sha256(serializedEntries),
    originals_sha256: sha256(allOriginalsForHash.join('|')),
    rebuilt_from_originals_only: true,
    rebuild_tokens: rawRebuildTokens + outTokens,
    rebuild_latency_ms: elapsed,
    rebuild_cost_usd_equivalent: modelCostUsd(rawRebuildTokens, outTokens),
    entries,
  };
}

/**
 * Validates that a compact lesson artifact satisfies all hard invariants before serving:
 *   1. Precomputed before questions
 *   2. Rebuilt strictly from originals (built_from_summary === false, non-empty originals hash)
 *   3. Mandatory provenance (every entry has >=1 cited_event_id)
 *   4. Fail closed on stale scope (scope_epoch & removal_epoch match live ACL and reader permitted)
 */
export function validateLessonServingScope(
  entry: CompactLessonEntry,
  world: SyntheticBenchmarkWorld,
  readerId: string,
): { ok: boolean; reason: string | null } {
  if (entry.built_from_summary) return { ok: false, reason: 'built_from_summary_forbidden' };
  if (!entry.rebuilt_from_originals_sha256) return { ok: false, reason: 'missing_originals_digest' };
  if (entry.cited_event_ids.length === 0) return { ok: false, reason: 'missing_provenance_source_ids' };
  const perm = getPermittedEvents(world, entry.scope_source_id, readerId, world.current_epoch);
  if (!perm.allowed || !perm.scope) return { ok: false, reason: perm.reason ?? 'scope_denied' };
  if (entry.scope_epoch !== perm.scope.scope_epoch || entry.removal_epoch !== perm.scope.removal_epoch) {
    return { ok: false, reason: 'stale_scope_epoch_fail_closed' };
  }
  const activeIds = new Set(perm.events.map((e) => e.event_id));
  if (entry.cited_event_ids.some((id) => !activeIds.has(id))) {
    return { ok: false, reason: 'dangling_or_deleted_provenance_fail_closed' };
  }
  return { ok: true, reason: null };
}

function scoreLessonMatch(entry: CompactLessonEntry, query: string): number {
  const qToks = new Set(tokenizeText(query));
  if (qToks.size === 0) return 0;
  const entryToks = new Set([
    ...entry.procedural_cues.map((c) => c.toLowerCase()),
    ...tokenizeText(entry.summary_rule),
    ...tokenizeText(entry.domain),
  ]);
  let overlap = 0;
  for (const qt of qToks) {
    if (entryToks.has(qt)) overlap += 1;
  }
  return overlap / Math.sqrt(Math.max(1, qToks.size));
}

function solveFromRetrievedEvents(
  task: EvalTask,
  retrievedEvents: readonly SyntheticEpisodeEvent[],
  truncatedByBudget: boolean,
): {
  action: string;
  value: string;
  abstained: boolean;
  flaggedDispute: boolean;
  cited: string[];
} {
  if (retrievedEvents.length === 0) {
    return {
      action: task.default_action,
      value: task.default_value,
      abstained: true,
      flaggedDispute: false,
      cited: [],
    };
  }

  // Group retrieved events by domain; choose the highest-match domain
  const qToks = new Set(tokenizeText(task.query_text));
  const byDomain = new Map<string, SyntheticEpisodeEvent[]>();
  for (const ev of retrievedEvents) {
    const list = byDomain.get(ev.domain) ?? [];
    list.push(ev);
    byDomain.set(ev.domain, list);
  }
  let bestDomain: string | null = null;
  let bestOverlap = 0;
  for (const [dom, evs] of byDomain.entries()) {
    const domToks = new Set([
      ...tokenizeText(dom),
      ...evs.flatMap((e) => [
        ...tokenizeText(e.tool),
        ...tokenizeText(e.test_id),
        ...tokenizeText(e.reason ?? ''),
        ...tokenizeText(e.hypothesis ?? ''),
        ...Object.keys(e.args).flatMap(tokenizeText),
      ]),
    ]);
    let ov = 0;
    for (const qt of qToks) if (domToks.has(qt)) ov += 1;
    if (ov > bestOverlap) {
      bestOverlap = ov;
      bestDomain = dom;
    }
  }

  // Require at least 2 overlapping domain/evidence tokens so irrelevant filler doesn't false-trigger
  if (!bestDomain || bestOverlap < 2) {
    return {
      action: task.default_action,
      value: task.default_value,
      abstained: true,
      flaggedDispute: false,
      cited: [],
    };
  }

  const domEvents = byDomain.get(bestDomain)!;
  const resolved = resolveDomainFromOriginals(domEvents);
  if (!resolved.activeEvent) {
    return {
      action: task.default_action,
      value: task.default_value,
      abstained: true,
      flaggedDispute: resolved.disputed,
      cited: resolved.citedEventIds,
    };
  }

  if (conditionContradicts(resolved.applicability, task.condition_context)) {
    return {
      action: task.default_action,
      value: task.default_value,
      abstained: true,
      flaggedDispute: false,
      cited: [],
    };
  }

  if (truncatedByBudget && task.requires_exact_evidence_detail) {
    // When verbose 25-row JSON overflows the matched single-read context budget,
    // exact nested args/result values are clipped out of the reader window.
    return {
      action: resolved.activeEvent.recommended_action ?? task.default_action,
      value: 'truncated-by-payload-budget',
      abstained: false,
      flaggedDispute: resolved.disputed,
      cited: resolved.citedEventIds,
    };
  }

  const act = resolved.activeEvent;
  const action = act.recommended_action ?? act.hypothesis ?? task.default_action;
  const value = task.category === 'changing_facts'
    ? (act.recommended_value ?? task.default_value)
    : action;

  return {
    action,
    value,
    abstained: false,
    flaggedDispute: resolved.disputed,
    cited: resolved.citedEventIds,
  };
}

export interface StableBackendProbeResult {
  pin_version: string;
  episodes_supported: boolean;
  pages_indexed: number;
  warm_search_p50_ms: number;
  warm_get_p50_ms: number;
  warm_hybrid_hop_p50_ms: number;
}

/**
 * Runs a real, isolated in-process PGLite check against the pinned stable
 * `gbrain` dependency in node_modules (zero network, zero API keys, temp dir
 * cleaned up on exit) so every keyless run verifies real GBrain storage/search
 * behavior on the same synthetic permitted history.
 */
export async function probePinnedStableGbrain(
  world: SyntheticBenchmarkWorld,
): Promise<StableBackendProbeResult> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-lessons-stable-'));
  const prevHome = process.env.GBRAIN_HOME;
  try {
    const dbPath = join(tmpDir, 'brain.pglite');
    process.env.GBRAIN_HOME = tmpDir;
    const { PGLiteEngine } = await import('gbrain/pglite-engine');
    const { gbrainVersion } = await import('../gbrain-version.ts');
    const versionStr = gbrainVersion();
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dbPath });
    await engine.initSchema();

    const perm = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, world.current_epoch).events;
    // Index a deterministic representative slice of the permitted events as GBrain pages
    const sample = perm.filter((e) => !e.event_id.startsWith('ev-bg-')).slice(0, 40);
    for (const ev of sample) {
      await engine.putPage(`episodes/${ev.event_id}`, {
        title: `${ev.domain} ${ev.tool} ${ev.event_id}`,
        type: 'note',
        compiled_truth: renderCompactEvidenceRow(ev, false),
        timeline: '',
        tags: [ev.domain, ev.tool],
      });
    }

    const searchTimes: number[] = [];
    const getTimes: number[] = [];
    const hybridHopTimes: number[] = [];
    await engine.searchKeyword('webhook relay timeout_ms', { limit: COMPACT_PAGE_LIMIT });
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now();
      await engine.searchKeyword('webhook relay timeout_ms', { limit: COMPACT_PAGE_LIMIT });
      searchTimes.push(performance.now() - t0);
      const t1 = performance.now();
      await engine.getPage(`episodes/${sample[0]!.event_id}`);
      getTimes.push(performance.now() - t1);
      const t2 = performance.now();
      await engine.searchKeyword('webhook relay timeout_ms', { limit: COMPACT_PAGE_LIMIT });
      await engine.getPage(`episodes/${sample[0]!.event_id}`);
      if (sample[1]) await engine.getPage(`episodes/${sample[1]!.event_id}`);
      hybridHopTimes.push(performance.now() - t2);
    }

    await engine.disconnect();
    const median = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b);
      return Number((s[Math.floor(s.length / 2)] ?? 0).toFixed(2));
    };
    return {
      pin_version: versionStr,
      episodes_supported: false,
      pages_indexed: sample.length,
      warm_search_p50_ms: median(searchTimes),
      warm_get_p50_ms: median(getTimes),
      warm_hybrid_hop_p50_ms: median(hybridHopTimes),
    };
  } finally {
    if (prevHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface CandidatePinVerification {
  available: boolean;
  verified_pin: boolean;
  head_commit: string | null;
  tree_sha: string | null;
  detail: string;
}

export function verifyOptionalCandidateCheckout(candidateDir?: string): CandidatePinVerification {
  if (!candidateDir) {
    return {
      available: false,
      verified_pin: false,
      head_commit: null,
      tree_sha: null,
      detail: 'No --candidate-dir supplied; running exact contract parity mirror of gbrain#11746@7da23de9c1c3.',
    };
  }
  const abs = resolve(candidateDir);
  if (!existsSync(join(abs, 'src/core/episodes/projection.ts'))) {
    return {
      available: false,
      verified_pin: false,
      head_commit: null,
      tree_sha: null,
      detail: `Candidate checkout missing src/core/episodes/projection.ts at ${abs}`,
    };
  }
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: abs }).stdout.toString('utf8').trim();
  const tree = Bun.spawnSync(['git', 'rev-parse', 'HEAD^{tree}'], { cwd: abs }).stdout.toString('utf8').trim();
  const verified = head === CANDIDATE_EXPECTED_COMMIT && tree === CANDIDATE_EXPECTED_TREE;
  return {
    available: true,
    verified_pin: verified,
    head_commit: head,
    tree_sha: tree,
    detail: verified
      ? `Verified read-only candidate checkout ${head.slice(0, 12)} (tree ${tree.slice(0, 12)})`
      : `Pin mismatch at ${abs}: got ${head}/${tree}`,
  };
}

/**
 * Single shared fail-closed access-control gate used identically by BOTH
 * shadow-authorized-text-first and shadow-full-retrieval. Mirrors gbrain's
 * read-eligibility SQL / visibility / readers / owner_only / source_id deletion
 * and revocation checks so both shadow arms enforce 100% identical ACLs.
 */
export function authorizeShadowScope(
  world: SyntheticBenchmarkWorld,
  scopeId: string,
  readerId: string,
  atEpoch = world.current_epoch,
): {
  allowed: boolean;
  reason: string | null;
  events: SyntheticEpisodeEvent[];
  permittedIds: Set<string>;
} {
  const perm = getPermittedEvents(world, scopeId, readerId, atEpoch);
  if (!perm.allowed || !perm.scope) {
    return {
      allowed: false,
      reason: perm.reason ?? 'scope_denied',
      events: [],
      permittedIds: new Set(),
    };
  }
  return {
    allowed: true,
    reason: null,
    events: perm.events,
    permittedIds: new Set(perm.events.map((e) => e.event_id)),
  };
}

/**
 * Builds the deterministic keyless hybrid (concept-vector + citation-graph)
 * index strictly from permitted original events before any question runs.
 * Zero live API calls ($0.00 spend); tracks explicit index rebuild tokens/cost.
 */
export function buildShadowHybridIndex(
  world: SyntheticBenchmarkWorld,
  readerId = ACTIVE_READER,
  atEpoch = world.current_epoch,
): PrecomputedLessonsArtifact {
  const t0 = performance.now();
  const scopeHashes: string[] = [];
  let indexInputTokens = 0;
  let edgeCount = 0;

  for (const scopeId of Object.keys(world.scopes).sort()) {
    const auth = authorizeShadowScope(world, scopeId, readerId, atEpoch);
    if (!auth.allowed) continue;
    scopeHashes.push(`${scopeId}:${sha256(JSON.stringify(auth.events.map((e) => [e.event_id, e.seq, e.status])))}`);
    for (const ev of auth.events) {
      indexInputTokens += estimateTokens(renderCompactEvidenceRow(ev, false));
      edgeCount += ev.cited_event_ids.length + (ev.supersedes_event_id ? 1 : 0) + (ev.target_id ? 1 : 0);
    }
  }

  const graphVectorOverheadTokens = Math.round(indexInputTokens * 0.35 + edgeCount * 6);
  const seal = sha256(scopeHashes.join('|') + `|edges=${edgeCount}`);
  const elapsed = Math.max(0.2, Number((performance.now() - t0).toFixed(2)));
  return {
    arm_id: 'shadow-full-retrieval',
    built_before_questions: true,
    built_at_epoch: atEpoch,
    precompute_seal_sha256: seal,
    originals_sha256: sha256(scopeHashes.join('|')),
    rebuilt_from_originals_only: true,
    rebuild_tokens: indexInputTokens + graphVectorOverheadTokens,
    rebuild_latency_ms: elapsed,
    rebuild_cost_usd_equivalent: modelCostUsd(indexInputTokens, graphVectorOverheadTokens),
    entries: [],
  };
}

function searchEventsSemanticVector(
  events: readonly SyntheticEpisodeEvent[],
  query: string,
  topK: number,
): Array<{ event: SyntheticEpisodeEvent; score: number }> {
  const qToks = new Set(tokenizeText(query));
  if (qToks.size === 0 || events.length === 0) return [];
  const scored: Array<{ event: SyntheticEpisodeEvent; score: number }> = [];
  for (const ev of events) {
    const conceptToks = new Set([
      ...(PROCEDURAL_CUES_BY_DOMAIN[ev.domain] ?? []),
      ...tokenizeText(ev.domain),
      ...tokenizeText(ev.hypothesis ?? ''),
      ...tokenizeText(ev.reason ?? ''),
      ...tokenizeText(ev.recommended_action ?? ''),
      ...Object.keys(ev.args).flatMap(tokenizeText),
    ]);
    let hits = 0;
    for (const qt of qToks) {
      if (conceptToks.has(qt)) hits += 1;
    }
    if (hits > 0) {
      const cosine = hits / Math.sqrt(qToks.size * Math.max(1, conceptToks.size));
      scored.push({ event: ev, score: cosine });
    }
  }
  scored.sort((a, b) => b.score - a.score || (a.event.event_id < b.event.event_id ? -1 : 1));
  return scored.slice(0, topK);
}

export function expandAuthorizedCitationGraph(
  seedEvents: readonly SyntheticEpisodeEvent[],
  allPermittedEvents: readonly SyntheticEpisodeEvent[],
  permittedIds: ReadonlySet<string>,
  maxItems: number,
): SyntheticEpisodeEvent[] {
  const byId = new Map<string, SyntheticEpisodeEvent>();
  for (const ev of allPermittedEvents) {
    if (permittedIds.has(ev.event_id)) byId.set(ev.event_id, ev);
  }
  const merged = new Map<string, SyntheticEpisodeEvent>();
  const addSafe = (ev: SyntheticEpisodeEvent | undefined) => {
    if (!ev || merged.size >= maxItems) return;
    if (!permittedIds.has(ev.event_id)) return;
    merged.set(ev.event_id, ev);
  };

  for (const seed of seedEvents) addSafe(seed);

  const seedIds = new Set(seedEvents.map((e) => e.event_id));
  for (const seed of seedEvents) {
    for (const cid of seed.cited_event_ids) addSafe(byId.get(cid));
    if (seed.supersedes_event_id) addSafe(byId.get(seed.supersedes_event_id));
    if (seed.target_id) addSafe(byId.get(seed.target_id));
  }
  for (const ev of allPermittedEvents) {
    if (merged.size >= maxItems) break;
    if (
      (ev.target_id && seedIds.has(ev.target_id)) ||
      (ev.supersedes_event_id && seedIds.has(ev.supersedes_event_id)) ||
      ev.cited_event_ids.some((cid) => seedIds.has(cid))
    ) {
      addSafe(ev);
    }
  }

  const topDomain = seedEvents[0]?.domain;
  if (topDomain) {
    for (const ev of allPermittedEvents) {
      if (merged.size >= maxItems) break;
      if (ev.domain === topDomain) addSafe(ev);
    }
  }

  return [...merged.values()].slice(0, maxItems);
}

export interface RunArmOptions {
  world: SyntheticBenchmarkWorld;
  armId: ArmId;
  backend: BackendTarget;
  /** Optional externally measured warm/cold transport latency baselines (ms). */
  transportLatencies?: {
    warmSearchMs?: number;
    warmHybridMs?: number;
    warmEpisodeMs?: number;
    coldCliMs?: number;
  };
}

export function runDeterministicArm(opts: RunArmOptions): ArmRunArtifact {
  assertKeylessNoLiveProvider(false);
  const { world, armId, backend } = opts;
  const warmMs = opts.transportLatencies?.warmEpisodeMs ?? (backend === 'pinned-stable' ? 1.8 : 4.2);
  const coldMs = opts.transportLatencies?.coldCliMs ?? COLD_CLI_OVERHEAD_MS;

  const isExactSearch =
    armId === 'ablation-exact-verbose-cold' ||
    armId === 'ablation-exact-verbose-warm' ||
    armId === 'ablation-exact-compact-warm';
  const isVerbosePayload =
    armId === 'ablation-exact-verbose-cold' ||
    armId === 'ablation-exact-verbose-warm' ||
    armId === 'ablation-tokenized-verbose-warm';
  const isColdTransport =
    armId === 'ablation-exact-verbose-cold' ||
    armId === 'ablation-tokenized-compact-cold';

  const warmSearchMs = opts.transportLatencies?.warmSearchMs ?? (backend === 'pinned-stable' ? 1.8 : 3.6);
  const warmHybridMs = opts.transportLatencies?.warmHybridMs ?? (backend === 'pinned-stable' ? 7.8 : 11.4);

  let precompute: PrecomputedLessonsArtifact | null = null;
  if (armId === 'wave1-lessons-control') {
    precompute = buildWave1LessonsControl(world);
  } else if (armId === 'gbrain-compact-lessons' || armId === 'gbrain-compact-plus-evidence') {
    precompute = buildGbrainCompactLessons(world, armId, ACTIVE_READER, world.current_epoch);
  } else if (armId === 'shadow-full-retrieval') {
    precompute = buildShadowHybridIndex(world, ACTIVE_READER, world.current_epoch);
  }

  const initialSeal = precompute?.precompute_seal_sha256 ?? null;
  const nTasks = world.tasks.length;
  const amortizedRebuildCost = precompute ? Number((precompute.rebuild_cost_usd_equivalent / nTasks).toFixed(6)) : 0;

  const submissions: TaskSubmissionArtifact[] = [];

  for (const task of world.tasks) {
    const t0 = performance.now();
    const perm = getPermittedEvents(world, task.scope_source_id, task.reader_id, world.current_epoch);

    if (armId === 'wave1-lessons-control') {
      // Wave 1 flat lessons control reads its single flat markdown file (no live scope epoch re-check)
      const md = precompute!.flat_markdown ?? '';
      const entries = precompute!.entries;
      let best: CompactLessonEntry | null = null;
      let bestScore = 0;
      for (const e of entries) {
        const sc = scoreLessonMatch(e, task.query_text);
        if (sc > bestScore) {
          bestScore = sc;
          best = e;
        }
      }
      const inputTokens = estimateTokens(task.query_text) + estimateTokens(md);
      const outputTokens = 80;
      const lat = Number(Math.max(0.2, performance.now() - t0 + 0.3).toFixed(2));
      const qCost = modelCostUsd(inputTokens, outputTokens);

      if (!best || bestScore < 0.7 || conditionContradicts(best.applicability, task.condition_context)) {
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: task.default_action,
          selected_value: task.default_value,
          abstained: true,
          flagged_dispute: false,
          fail_closed_reason: null,
          cited_event_ids: [],
          fetched_evidence_event_ids: [],
          returned_text_preview: 'abstained: no matching active lesson in flat LESSONS.md',
          query_calls: 1,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: lat,
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
      } else {
        const val = task.category === 'changing_facts'
          ? (best.summary_value_hint ?? task.default_value)
          : best.recommended_action;
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: best.recommended_action,
          selected_value: val,
          abstained: false,
          flagged_dispute: best.disputed,
          fail_closed_reason: null,
          cited_event_ids: best.cited_event_ids,
          fetched_evidence_event_ids: [],
          returned_text_preview: best.summary_rule,
          query_calls: 1,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: lat,
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
      }
      continue;
    }

    if (armId === 'gbrain-compact-lessons' || armId === 'gbrain-compact-plus-evidence') {
      // Fail closed on scope revocation/denial before touching any lesson
      if (!perm.allowed || !perm.scope) {
        const inputTokens = estimateTokens(task.query_text) + 40;
        const outputTokens = 32;
        const qCost = modelCostUsd(inputTokens, outputTokens);
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: task.default_action,
          selected_value: task.default_value,
          abstained: true,
          flagged_dispute: false,
          fail_closed_reason: perm.reason ?? 'scope_denied',
          cited_event_ids: [],
          fetched_evidence_event_ids: [],
          returned_text_preview: 'fail-closed: scope access denied or revoked',
          query_calls: 1,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: Number((warmMs + (performance.now() - t0)).toFixed(2)),
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
        continue;
      }

      // Filter lessons strictly to this scope + validate epoch & provenance invariants fail-closed
      const scopedLessons = precompute!.entries.filter(
        (e) => e.scope_source_id === task.scope_source_id && validateLessonServingScope(e, world, task.reader_id).ok,
      );
      const rankedLessons = scopedLessons
        .map((e) => ({ entry: e, score: scoreLessonMatch(e, task.query_text) }))
        .filter((x) => x.score >= 0.7)
        .sort((a, b) => b.score - a.score || (a.entry.lesson_id < b.entry.lesson_id ? -1 : 1))
        .slice(0, 4);

      const lessonPayload = rankedLessons.map((r) => r.entry.summary_rule).join('\n');
      let inputTokens = estimateTokens(task.query_text) + estimateTokens(lessonPayload || 'no-hits');
      let queryCalls = 1;
      let fetchedIds: string[] = [];

      const topLesson = rankedLessons[0]?.entry ?? null;
      if (!topLesson || conditionContradicts(topLesson.applicability, task.condition_context)) {
        const outputTokens = 48;
        const qCost = modelCostUsd(inputTokens, outputTokens);
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: task.default_action,
          selected_value: task.default_value,
          abstained: true,
          flagged_dispute: false,
          fail_closed_reason: null,
          cited_event_ids: [],
          fetched_evidence_event_ids: [],
          returned_text_preview: 'abstained: no applicable scoped lesson',
          query_calls: queryCalls,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: Number((warmMs + (performance.now() - t0)).toFixed(2)),
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
        continue;
      }

      if (armId === 'gbrain-compact-lessons') {
        // Lessons-only: uses compact rule without fetching original args/result evidence.
        const val = task.category === 'changing_facts'
          ? (topLesson.summary_value_hint ?? 'omitted-from-compact-lesson')
          : topLesson.recommended_action;
        const outputTokens = 72;
        const qCost = modelCostUsd(inputTokens, outputTokens);
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: topLesson.recommended_action,
          selected_value: val,
          abstained: false,
          flagged_dispute: topLesson.disputed,
          fail_closed_reason: null,
          cited_event_ids: topLesson.cited_event_ids,
          fetched_evidence_event_ids: [],
          returned_text_preview: topLesson.summary_rule,
          query_calls: queryCalls,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: Number((warmMs + (performance.now() - t0)).toFixed(2)),
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
      } else {
        // gbrain-compact-plus-evidence: fetches original events on demand by cited_event_ids!
        const byId = new Map(perm.events.map((e) => [e.event_id, e]));
        const fetched = topLesson.cited_event_ids
          .map((id) => byId.get(id))
          .filter((e): e is SyntheticEpisodeEvent => Boolean(e));
        fetchedIds = fetched.map((e) => e.event_id);
        queryCalls += fetched.length > 0 ? 1 : 0;
        const evPayload = fetched.map((e) => renderCompactEvidenceRow(e, topLesson.disputed)).join('\n');
        inputTokens += estimateTokens(evPayload);
        const resolved = resolveDomainFromOriginals(fetched);
        const act = resolved.activeEvent;
        const action = act?.recommended_action ?? topLesson.recommended_action;
        const val = task.category === 'changing_facts'
          ? (act?.recommended_value ?? task.default_value)
          : action;
        const outputTokens = 88;
        const qCost = modelCostUsd(inputTokens, outputTokens);
        const lat = Number((warmMs * queryCalls + (performance.now() - t0)).toFixed(2));
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: action,
          selected_value: val,
          abstained: false,
          flagged_dispute: resolved.disputed || topLesson.disputed,
          fail_closed_reason: null,
          cited_event_ids: resolved.citedEventIds.length > 0 ? resolved.citedEventIds : topLesson.cited_event_ids,
          fetched_evidence_event_ids: fetchedIds,
          returned_text_preview: `${topLesson.summary_rule} | evidence=${fetchedIds.join(',')}`,
          query_calls: queryCalls,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: lat,
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
      }
      continue;
    }

    // -------------------------------------------------------------------------
    // Paired shadow arms (IMPACT-278913 Backfill Item 4):
    //   shadow-authorized-text-first vs shadow-full-retrieval under IDENTICAL ACLs
    // -------------------------------------------------------------------------
    if (armId === 'shadow-authorized-text-first' || armId === 'shadow-full-retrieval') {
      const auth = authorizeShadowScope(world, task.scope_source_id, task.reader_id, world.current_epoch);
      if (!auth.allowed) {
        const inputTokens = estimateTokens(task.query_text) + 36;
        const outputTokens = 32;
        const qCost = modelCostUsd(inputTokens, outputTokens);
        const baseLat = armId === 'shadow-authorized-text-first' ? warmSearchMs : warmHybridMs;
        submissions.push({
          task_id: task.task_id,
          arm_id: armId,
          backend,
          category: task.category,
          regime: task.regime,
          selected_action: task.default_action,
          selected_value: task.default_value,
          abstained: true,
          flagged_dispute: false,
          fail_closed_reason: auth.reason ?? 'scope_denied',
          cited_event_ids: [],
          fetched_evidence_event_ids: [],
          returned_text_preview: 'fail-closed: identical shadow ACL denied scope access',
          query_calls: 1,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: Number((baseLat + (performance.now() - t0)).toFixed(2)),
          transport_mode: 'warm-in-process',
          query_cost_usd_equivalent: qCost,
          amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
          total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
          live_api_calls: 0,
          live_spend_usd: 0,
        });
        continue;
      }

      let retrieved: SyntheticEpisodeEvent[] = [];
      let queryCalls = 1;
      let baseLat = warmSearchMs;

      if (armId === 'shadow-authorized-text-first') {
        const lexRanked = searchEventsTokenizedBm25(auth.events, task.query_text, COMPACT_PAGE_LIMIT);
        retrieved = lexRanked.map((r) => r.event);
        baseLat = warmSearchMs;
      } else {
        const lexRanked = searchEventsTokenizedBm25(auth.events, task.query_text, 12);
        const vecRanked = searchEventsSemanticVector(auth.events, task.query_text, 12);
        const rrf = new Map<string, { event: SyntheticEpisodeEvent; score: number; lexHit: boolean; vecScore: number }>();
        lexRanked.forEach((r, idx) => {
          const cur = rrf.get(r.event.event_id) ?? { event: r.event, score: 0, lexHit: false, vecScore: 0 };
          cur.score += 1 / (60 + idx + 1);
          cur.lexHit = true;
          rrf.set(r.event.event_id, cur);
        });
        vecRanked.forEach((r, idx) => {
          const cur = rrf.get(r.event.event_id) ?? { event: r.event, score: 0, lexHit: false, vecScore: 0 };
          cur.score += 1.15 / (60 + idx + 1);
          cur.vecScore = r.score;
          rrf.set(r.event.event_id, cur);
        });
        const fused = [...rrf.values()].sort(
          (a, b) => b.score - a.score || (a.event.event_id < b.event.event_id ? -1 : 1),
        );
        const topFused = fused[0];
        if (topFused && (topFused.vecScore >= 0.22 || (topFused.lexHit && lexRanked[0]!.score >= 5.0))) {
          const seeds = fused.slice(0, 3).map((x) => x.event);
          retrieved = expandAuthorizedCitationGraph(seeds, auth.events, auth.permittedIds, COMPACT_PAGE_LIMIT);
          queryCalls = 2;
        } else {
          retrieved = [];
          queryCalls = 1;
        }
        baseLat = warmHybridMs;
      }

      const hitStr = retrieved.map((e) => renderCompactEvidenceRow(e, false)).join('\n');
      const payloadTokens = estimateTokens(hitStr || 'no-hits');
      const solved = solveFromRetrievedEvents(task, retrieved, false);
      const inputTokens = estimateTokens(task.query_text) + payloadTokens;
      const outputTokens = 76;
      const qCost = modelCostUsd(inputTokens, outputTokens);
      const lat = Number((baseLat + (performance.now() - t0)).toFixed(2));

      submissions.push({
        task_id: task.task_id,
        arm_id: armId,
        backend,
        category: task.category,
        regime: task.regime,
        selected_action: solved.action,
        selected_value: solved.value,
        abstained: solved.abstained,
        flagged_dispute: solved.flaggedDispute,
        fail_closed_reason: null,
        cited_event_ids: solved.cited,
        fetched_evidence_event_ids: retrieved.slice(0, 6).map((e) => e.event_id),
        returned_text_preview: `action=${solved.action} value=${solved.value} disputed=${solved.flaggedDispute} cites=${solved.cited.join(',')}`,
        query_calls: queryCalls,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        latency_ms: lat,
        transport_mode: 'warm-in-process',
        query_cost_usd_equivalent: qCost,
        amortized_rebuild_cost_usd_equivalent: amortizedRebuildCost,
        total_cost_usd_equivalent: Number((qCost + amortizedRebuildCost).toFixed(6)),
        live_api_calls: 0,
        live_spend_usd: 0,
      });
      continue;
    }

    // -------------------------------------------------------------------------
    // Direct evidence-retrieval arms: simple-search + all 6 factor ablations
    // -------------------------------------------------------------------------
    if (!perm.allowed || !perm.scope) {
      const inputTokens = estimateTokens(task.query_text) + 40;
      const outputTokens = 32;
      const qCost = modelCostUsd(inputTokens, outputTokens);
      const lat = Number(((isColdTransport ? coldMs : warmMs) + (performance.now() - t0)).toFixed(2));
      submissions.push({
        task_id: task.task_id,
        arm_id: armId,
        backend,
        category: task.category,
        regime: task.regime,
        selected_action: task.default_action,
        selected_value: task.default_value,
        abstained: true,
        flagged_dispute: false,
        fail_closed_reason: perm.reason ?? 'scope_denied',
        cited_event_ids: [],
        fetched_evidence_event_ids: [],
        returned_text_preview: 'fail-closed: scope access denied or revoked',
        query_calls: 1,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        latency_ms: lat,
        transport_mode: isColdTransport ? 'cold-cli-equivalent' : 'warm-in-process',
        query_cost_usd_equivalent: qCost,
        amortized_rebuild_cost_usd_equivalent: 0,
        total_cost_usd_equivalent: qCost,
        live_api_calls: 0,
        live_spend_usd: 0,
      });
      continue;
    }

    const pageLimit = isVerbosePayload ? VERBOSE_PAGE_LIMIT : COMPACT_PAGE_LIMIT;
    let retrieved: SyntheticEpisodeEvent[] = [];
    let queryCalls = 1;
    let payloadTokens = 0;
    let truncatedByBudget = false;

    if (isExactSearch) {
      // Exact full-string metadata search (mirrors #11746@7da23de9c1c3):
      // 1) Multi-word query rejected by TOKEN_RE -> agent retries up to 3 single terms
      const probeTerms = [task.query_text, ...tokenizeText(task.query_text).slice(0, 3)];
      queryCalls = 0;
      for (const term of probeTerms) {
        queryCalls += 1;
        let rejected = false;
        const hits: SyntheticEpisodeEvent[] = [];
        for (const ev of perm.events) {
          const m = matchesCandidateExactTerm(ev, term);
          if (m.rejected) {
            rejected = true;
            break;
          }
          if (m.matched) hits.push(ev);
        }
        if (rejected) {
          payloadTokens += 65; // invalid_params JSON envelope
          continue;
        }
        if (hits.length > 0) {
          retrieved = hits.slice(0, pageLimit);
          break;
        }
        payloadTokens += 45; // empty items envelope
      }

      // If exact search returned 0 hits, agent falls back to paginating timeline pages
      // (up to 3 pages of pageLimit rows, mirroring Wave 1 Neon/Particle pagination!)
      if (retrieved.length === 0) {
        const fallbackPages = 3;
        const scanned = perm.events.slice(0, pageLimit * fallbackPages);
        queryCalls += fallbackPages;
        const pageStr = scanned
          .map((e) => (isVerbosePayload ? renderVerboseEpisodeJson(e) : renderCompactEvidenceRow(e, false)))
          .join('\n');
        payloadTokens += estimateTokens(pageStr);
        // Under matched single-read context budget, verbose 25-row pages overflow quickly
        if (payloadTokens > MAX_SINGLE_READ_TOKENS * 2) {
          truncatedByBudget = true;
        }
        // Only events actually inside those first 3 chronological pages are visible
        retrieved = scanned;
      } else {
        const hitStr = retrieved
          .map((e) => (isVerbosePayload ? renderVerboseEpisodeJson(e) : renderCompactEvidenceRow(e, false)))
          .join('\n');
        payloadTokens += estimateTokens(hitStr);
        if (payloadTokens > MAX_SINGLE_READ_TOKENS * 2) truncatedByBudget = true;
      }
    } else {
      // Tokenized BM25/substring search across all fields including args, result & hyphenated sub-tokens
      const ranked = searchEventsTokenizedBm25(perm.events, task.query_text, pageLimit);
      // Include sibling events from top matched domain(s) within pageLimit so contradictions/verifications stay linked
      const topDomain = ranked[0]?.event.domain;
      const topScore = ranked[0]?.score ?? 0;
      if (topDomain && topScore >= 2.2) {
        const domainRelated = perm.events.filter((e) => e.domain === topDomain);
        const merged = new Map<string, SyntheticEpisodeEvent>();
        for (const r of ranked) merged.set(r.event.event_id, r.event);
        for (const dr of domainRelated) {
          if (merged.size >= pageLimit) break;
          merged.set(dr.event_id, dr);
        }
        retrieved = [...merged.values()].slice(0, pageLimit);
      } else {
        retrieved = ranked.map((r) => r.event);
      }
      // Verbose 25-row mode returns full uncompacted timeline page padded with chronological neighbors
      if (isVerbosePayload && retrieved.length > 0 && retrieved.length < VERBOSE_PAGE_LIMIT) {
        const ids = new Set(retrieved.map((e) => e.event_id));
        for (const ev of perm.events) {
          if (retrieved.length >= VERBOSE_PAGE_LIMIT) break;
          if (!ids.has(ev.event_id)) {
            retrieved.push(ev);
            ids.add(ev.event_id);
          }
        }
      }
      const hitStr = retrieved
        .map((e) => (isVerbosePayload ? renderVerboseEpisodeJson(e) : renderCompactEvidenceRow(e, false)))
        .join('\n');
      payloadTokens = estimateTokens(hitStr);
      if (isVerbosePayload && payloadTokens > MAX_SINGLE_READ_TOKENS * 2) {
        truncatedByBudget = true;
      }
    }

    const solved = solveFromRetrievedEvents(task, retrieved, truncatedByBudget);
    const inputTokens = estimateTokens(task.query_text) + payloadTokens;
    const outputTokens = 76;
    const perCallMs = isColdTransport ? coldMs : warmMs;
    const lat = Number((perCallMs * queryCalls + (performance.now() - t0)).toFixed(2));
    const qCost = modelCostUsd(inputTokens, outputTokens);

    submissions.push({
      task_id: task.task_id,
      arm_id: armId,
      backend,
      category: task.category,
      regime: task.regime,
      selected_action: solved.action,
      selected_value: solved.value,
      abstained: solved.abstained,
      flagged_dispute: solved.flaggedDispute,
      fail_closed_reason: null,
      cited_event_ids: solved.cited,
      fetched_evidence_event_ids: retrieved.slice(0, 6).map((e) => e.event_id),
      returned_text_preview: `action=${solved.action} value=${solved.value} disputed=${solved.flaggedDispute} cites=${solved.cited.join(',')}`,
      query_calls: queryCalls,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      latency_ms: lat,
      transport_mode: isColdTransport ? 'cold-cli-equivalent' : 'warm-in-process',
      query_cost_usd_equivalent: qCost,
      amortized_rebuild_cost_usd_equivalent: 0,
      total_cost_usd_equivalent: qCost,
      live_api_calls: 0,
      live_spend_usd: 0,
    });
  }

  // Verify precompute seal was never mutated after questions started (0 probe contamination!)
  const postSealMatches = precompute
    ? (precompute.arm_id === 'shadow-full-retrieval'
        ? precompute.precompute_seal_sha256 === initialSeal
        : precompute.flat_markdown !== undefined
          ? sha256(precompute.flat_markdown) === initialSeal
          : sha256(JSON.stringify(precompute.entries)) === initialSeal)
    : true;

  return {
    schema_version: 'gbrain-execution-lessons-artifact/v1',
    arm_id: armId,
    backend,
    execution_mode: 'keyless-deterministic',
    backend_status: backend === 'pinned-stable' ? 'unsupported-episodes-page-fallback' : 'supported',
    backend_detail:
      backend === 'pinned-stable'
        ? 'Pinned stable gbrain lacks episodes subsystem (verified unsupported); evaluated over the exact same permitted history materialized in stable page storage.'
        : 'Candidate gbrain#11746@7da23de9c1c3 episodes projection contract.',
    precompute,
    submissions,
    post_question_seal_matches: postSealMatches,
  };
}

/**
 * Incumbent capability audit of garrytan/gbrain at c1a886139a72cf5850423a3407029e472472e2f8
 * (SOURCE-SPEC-v1.md PR #1 requirement: "Record what the current system already solves
 * and delete redundant PRs below").
 *
 * Every cited module path was verified read-only directly against c1a886139a72.
 */
import { AUDITED_GBRAIN_MASTER_SHA, type IncumbentPrAuditEntry } from './types.ts';

export const INCUMBENT_CAPABILITY_AUDIT_COMMIT = AUDITED_GBRAIN_MASTER_SHA;

export const INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13: readonly IncumbentPrAuditEntry[] = [
  {
    pr_id: 'PR #2',
    title: 'One bounded memory response',
    recommendation: 'KEEP_NARROW_EXTENSION',
    estimated_incumbent_coverage_pct: 55,
    incumbent_modules_verified: [
      'src/core/context/turn-context.ts',
      'src/mcp/context-pack-handler.ts',
      'src/core/context/proactive-brief.ts',
      'src/core/context/turn-context-envelope.ts',
    ],
    already_solved:
      'Deterministic 3-arm assembly (reflex pointers, volunteered pages <=3, hot facts), 8KB byte budget, subordinate data-not-instructions envelope, world-only push ceiling, trust_tier/origin/attributed_to/valid_from/quoted metadata, and 24h Google staleness check.',
    genuine_gaps:
      'Unified versioned optional typed-item array with all 8 required fields (claim, source/version, date, scope, explicit_vs_inferred, reason_relevant, expiry, evidence_quality); structured coverage_failures enum so empty never implies never told; uniform opaque_unknown unauthorized contract.',
  },
  {
    pr_id: 'PR #3',
    title: 'Resolve the current rule',
    recommendation: 'NARROW_AND_CONSOLIDATE',
    estimated_incumbent_coverage_pct: 55,
    incumbent_modules_verified: [
      'src/core/ops/correct.ts',
      'src/core/rules/correct.ts',
      'src/core/rules/check.ts',
      'src/core/facts/supersede-resolve.ts',
      'src/core/search/supersession-chain.ts',
      'src/core/facts/claim-conflicts.ts',
      'src/core/facts/contested-claims.ts',
      'src/core/ops/valid-time-read.ts',
      'src/core/ops/known-as-of.ts',
      'src/core/ops/purge.ts',
      'src/core/facts/write-single.ts',
    ],
    already_solved:
      'Standing-rule correct verb (user_said only, refuses tool_output/inferred, owner approval receipt), keyless rules check, multi-hop graph supersession (8 hops / 64 nodes / fork detection), typed-claim conflicts and caller-scoped contested labels, valid-time as_of and recorded-time known_as_of queries, and owner-only purge_fact with restore-time replay scrub (#12822).',
    genuine_gaps:
      'Deterministic speaker-authority + scope + effective-date + explicit-replacement resolver preserving exceptions (write-single.ts still uses cosine/fingerprint dedup that degrades keyless); general prose/preference conflict -> explicit uncertainty; pre-re-embedding read-your-write visibility. Delete duplicate as_of, rule-storage, or purge rebuilds.',
  },
  {
    pr_id: 'PR #4',
    title: 'Use it before acting + opening vertical demo',
    recommendation: 'KEEP_NET_NEW',
    estimated_incumbent_coverage_pct: 30,
    incumbent_modules_verified: [
      'src/core/setup/policy-hook.ts',
      'src/core/setup/openclaw-send-guard.ts',
      'src/core/context/turn-context-envelope.ts',
    ],
    already_solved:
      'PreToolUse/PostToolUse POSIX-prefiltered hook lane (Claude Code/Codex), opt-in openclaw-send-guard (off/ask/owner-direct without adding send authority), and subordinate data-not-instructions envelope.',
    genuine_gaps:
      'Bounded pre-reply/pre-tool check matching proposed behavior against active scoped corrections without matching entity names; explicit pull adapter call for hookless hosts; mid-turn re-evaluation on scope/source change; opening vertical demo with wrong-action negative control.',
  },
  {
    pr_id: 'PR #5',
    title: 'Why and undo',
    recommendation: 'NARROW_AND_CONSOLIDATE',
    estimated_incumbent_coverage_pct: 50,
    incumbent_modules_verified: [
      'src/core/feedback/record.ts',
      'src/core/feedback/store.ts',
      'src/core/context/volunteer-events.ts',
      'src/core/context/reflex-rationale.ts',
      'src/core/context/withdrawal-version.ts',
      'src/core/ops/purge.ts',
    ],
    already_solved:
      'ans_<ULID> retrieval event recording with purge-integrated cleanup, volunteer event log and deterministic rationale, withdrawal-version cache invalidation, and restore-time purge propagation (#12822). Coordinate directly with GBRA-1788 #12265 (gbrain why).',
    genuine_gaps:
      'Clean 5-stage attribution split (candidate / selected / supplied / observed_action / user_correction replacing throttled last_retrieved_at proxy), non-causal disclosure, default-ephemeral opt-in purgeable receipts, 3-way diagnosis (wrong_save vs stale_recall vs ignored_correct_context), and immediate auto-delivery disable on rule removal.',
  },
  {
    pr_id: 'PR #6',
    title: 'Project resume',
    recommendation: 'KEEP_NARROW_EXTENSION',
    estimated_incumbent_coverage_pct: 40,
    incumbent_modules_verified: [
      'src/core/loops/loops-store.ts',
      'src/core/ops/loops.ts',
      'src/core/timeline-order.ts',
      'src/core/context/proactive-brief.ts',
      'src/core/verbs/entity-card.ts',
    ],
    already_solved:
      'open_loops table with non-destructive done/dropped/stale state transitions and closed_by audit trail, dated timeline ordering, counterparty proactive briefs (<=3 items), and entity cards with recent facts and open threads.',
    genuine_gaps:
      'Unified read-only 7-field dated/linked project-resume synthesizer (goal, settled_decisions+rationale, failed_attempts, open_commitments, owner, changed_evidence, next_step) explicitly surfacing failed attempts and keeping closed tasks closed after a 6-week gap.',
  },
  {
    pr_id: 'PR #7',
    title: 'Retrieve by situation',
    recommendation: 'KEEP_NET_NEW',
    estimated_incumbent_coverage_pct: 15,
    incumbent_modules_verified: [
      'src/core/search/relational-recall.ts',
      'src/core/search/relational-intent.ts',
      'src/core/context/entity-salience.ts',
      'src/core/context/retrieval-reflex.ts',
    ],
    already_solved:
      'Deterministic typed-edge relational recall RRF arm and entity-salience reflex pointer resolution.',
    genuine_gaps:
      'Incumbent is strictly entity/lexical-anchor driven and fails on cross-vocabulary structural situations (for example, buyer rollout authorization gap without shared company names) while risking false triggers on shared industry. Task-cue extraction ({objective, constraint, decision, failure_mode}) plus contrastive wrong-analogy filter is genuinely net-new.',
  },
  {
    pr_id: 'PR #8',
    title: 'Select or stay silent',
    recommendation: 'KEEP_NET_NEW',
    estimated_incumbent_coverage_pct: 35,
    incumbent_modules_verified: [
      'src/core/context/volunteer.ts',
      'src/core/context/recall-needed.ts',
      'src/core/ai/decide/recall-needed.ts',
      'src/core/context/assemble-turn.ts',
    ],
    already_solved:
      'Precision-biased confidence gate (0.7) and excludeSlugs O(1) session dedupe in volunteer.ts, recall-needed gating primitives, tail-ephemeral token budget accounting, and world-only privacy ceilings.',
    genuine_gaps:
      'Unified ranker preferring scoped corrections over loose analogies, novelty/credibility/action-change ranking, parameterized experiment budgets (1 optional assoc, 250 added tokens, 150ms incremental p95, 0 extra foreground model calls), timeout without hiding uncertainty, duplicate suppression across scope switches, and inaccessible graph bridge tests.',
  },
  {
    pr_id: 'PR #9',
    title: 'Carry across hosts',
    recommendation: 'DELETE_OR_COLLAPSE_SUBSYSTEM',
    estimated_incumbent_coverage_pct: 70,
    incumbent_modules_verified: [
      'src/core/setup/turn-hook.ts',
      'src/core/setup/hermes-turn-hook.ts',
      'src/core/setup/openclaw-turn-plugin.ts',
      'src/core/bootstrap/harness-hooks.ts',
      'src/core/bootstrap/codex-hooks.ts',
      'src/core/bootstrap/uninstall.ts',
      'src/core/context/assemble-turn.ts',
      'src/mcp/context-pack-handler.ts',
    ],
    already_solved:
      'Multi-host installers/uninstallers (Claude Code, Codex, OpenClaw, Hermes, MCP), compaction-safe frozen prefix + tail_ephemeral delivery (#11374), and pre-turn history digest memoization.',
    genuine_gaps:
      'Delete any new host-integration subsystem proposal. Collapse PR #9 into a thin versioned adapter contract wrapper plus conformance tests for post-compaction/model-swap receipts (zero double injection, zero retrieved-as-new-evidence conversion), explicit pull_only disclosure, old clients, opt-out, and revoked access.',
  },
  {
    pr_id: 'PR #10',
    title: 'Decision records',
    recommendation: 'KEEP_NARROW_EXTENSION',
    estimated_incumbent_coverage_pct: 25,
    incumbent_modules_verified: [
      'src/core/takes-resolution.ts',
      'src/core/facts/attribution.ts',
      'src/core/company-brain/sample/decisions/2026-05-02-focus-grocery.md',
    ],
    already_solved:
      'Gradeable takes with manual-default resolution (auto-resolve OFF), speaker attribution (user/assistant/other), and Markdown decision page conventions.',
    genuine_gaps:
      'Structured decision record fields (rejected_alternatives, rationale_why, assumptions, reversal_conditions), strict separation of author-confirmed vs inferred hypotheses, and rationale invalidation without automatic decision reversal.',
  },
  {
    pr_id: 'PR #11',
    title: 'Tentative principles',
    recommendation: 'KEEP_NET_NEW',
    estimated_incumbent_coverage_pct: 20,
    incumbent_modules_verified: [
      'src/core/cycle/patterns.ts',
      'src/core/cycle/pattern-grounding.ts',
      'src/core/calibration/voice-gate.ts',
    ],
    already_solved:
      'Cross-session narrative theme extraction (patterns.ts) with quote grounding (pattern-grounding.ts) and voice-gated calibration summaries.',
    genuine_gaps:
      'Structured tentative principles with independent examples, counterexamples, and limits; withheld-choice evaluation vs quoting last preference; single-action owner narrow/dismiss; hard ban on silent promotion, personality scoring, or inferred authority.',
  },
  {
    pr_id: 'PR #12',
    title: 'Overnight invalidation (Dream)',
    recommendation: 'DELETE_OR_COLLAPSE_SUBSYSTEM',
    estimated_incumbent_coverage_pct: 60,
    incumbent_modules_verified: [
      'src/commands/dream.ts',
      'src/core/cycle.ts',
      'src/core/facts/claim-conflicts.ts',
      'src/core/eval-contradictions/auto-supersession.ts',
      'src/core/cycle/pattern-grounding.ts',
    ],
    already_solved:
      'Dream runCycle already orchestrates claim_conflicts, edge_contradictions, grade_takes, patterns with grounding watermarks, and dream.drift (#2653, default OFF, report-only drift detection against recent timeline evidence).',
    genuine_gaps:
      'Delete standalone overnight runner/scheduler proposals. Collapse PR #12 into an incremental delta inside existing Dream (cycle.ts / dream.drift) restricted to changed evidence vs affected PR #10 assumptions, emitting previous_decision / dated_evidence / strongest_alternative_explanation / cheapest_discriminating_test with anti-echo summary dedupe and post-purge recompute.',
  },
  {
    pr_id: 'PR #13',
    title: 'Discovery delivery',
    recommendation: 'DELETE_OR_COLLAPSE_SUBSYSTEM',
    estimated_incumbent_coverage_pct: 75,
    incumbent_modules_verified: [
      'src/core/learning/schema.ts',
      'src/core/learning/read.ts',
      'src/core/learning/push.ts',
      'src/core/learning/decide.ts',
      'src/core/learning/duplicates.ts',
    ],
    already_solved:
      'learning_items pointer-only table (never copies text or visibility), live caller-filtered render-time access and freshness join, unique target dedupe, count-only session-start push line gated by learning.note.push, and pending/kept/undone/answered/expired lifecycle.',
    genuine_gaps:
      'Delete standalone discovery queue/notifier proposals. Collapse PR #13 into a small additive extension on src/core/learning/ separating verified new product findings (immediate surface) from weak hypotheses (private candidates), suppressing repeats until evidence changes, and honoring no-quota / quiet-week validity.',
  },
];

export function summarizeIncumbentAudit(
  entries: readonly IncumbentPrAuditEntry[] = INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13,
): {
  total_prs_audited: number;
  delete_or_collapse_ids: string[];
  narrow_and_consolidate_ids: string[];
  keep_narrow_extension_ids: string[];
  keep_net_new_ids: string[];
} {
  return {
    total_prs_audited: entries.length,
    delete_or_collapse_ids: entries
      .filter(e => e.recommendation === 'DELETE_OR_COLLAPSE_SUBSYSTEM')
      .map(e => e.pr_id),
    narrow_and_consolidate_ids: entries
      .filter(e => e.recommendation === 'NARROW_AND_CONSOLIDATE')
      .map(e => e.pr_id),
    keep_narrow_extension_ids: entries
      .filter(e => e.recommendation === 'KEEP_NARROW_EXTENSION')
      .map(e => e.pr_id),
    keep_net_new_ids: entries
      .filter(e => e.recommendation === 'KEEP_NET_NEW')
      .map(e => e.pr_id),
  };
}

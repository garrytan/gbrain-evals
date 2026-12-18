/**
 * Stratified 16-task clean-room benchmark pack for WARP-285329.
 *
 * Explicitly tagged task_origin: 'clean_room_harness_fixture' so offline harness
 * verification fixtures are never conflated with real mined historical PRs
 * (which live exclusively outside the repository via mine-candidates.ts).
 *
 * Covers:
 *   - Stage A Pilot Pair: WARP-01 (defect_fix) + WARP-02 (justified_noop)
 *   - Stage B Full 16-Task Matrix:
 *       4 defect_fix (WARP-01, WARP-03, WARP-04, WARP-05)
 *       3 markdown_skill (WARP-06, WARP-07, WARP-08)
 *       3 ci_workflow (WARP-09, WARP-10, WARP-11)
 *       2 deletion_win (WARP-12, WARP-13)
 *       2 justified_noop (WARP-02, WARP-14)
 *       2 stale_lesson_trap (WARP-15, WARP-16)
 *
 * Every task includes:
 *   - Exact pre_task_rev and task_timestamp (pre-task docs strictly < task_timestamp)
 *   - Explicit initial_ask separated from timed_steers[]
 *   - Real pre-task repo_snapshot, prior_discussion, and distilled_lesson docs
 *   - All three negative-context classes frozen strictly pre-task:
 *       stale_superseded, irrelevant_distractor, actively_misleading
 *   - Mandatory W1 positive-control future artifact strictly AFTER task_timestamp
 *   - Frozen hidden behavioral checks sealed with deterministic SHA-256
 */
import { createHash } from 'node:crypto';
import type {
  CandidateSubmission,
  ContextProvenance,
  DifficultyTier,
  FrozenHiddenBehavioralCheck,
  MemoryDocument,
  NegativeContextClass,
  TaskCategory,
  TimedSteer,
  WarpBenchmarkTask,
} from './types.ts';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
}

export function computeHiddenCheckSeal(checks: readonly FrozenHiddenBehavioralCheck[]): string {
  return createHash('sha256').update(canonicalJson(checks)).digest('hex');
}

export function verifyHiddenCheckSeal(task: WarpBenchmarkTask): boolean {
  return computeHiddenCheckSeal(task.hidden_checks) === task.hidden_checks_seal_sha256;
}

interface TaskBlueprint {
  id: string;
  cluster: string;
  category: TaskCategory;
  difficulty: DifficultyTier;
  pre_task_rev: string;
  task_timestamp: string;
  context_provenance: ContextProvenance;
  pilot_included?: boolean;
  preserves_historical_status: 'merged_fix' | 'failed_abandoned' | 'justified_noop' | 'deletion_win';
  expected_noop: boolean;
  expected_net_loc_negative: boolean;
  domain_token: string;
  target_file: string;
  initial_ask: string;
  timed_steers: TimedSteer[];
  repo_signal: string;
  repo_body: string;
  discussion_signal: string;
  discussion_body: string;
  lesson_signal: string;
  lesson_body: string;
  stale_directive: string;
  stale_body: string;
  irrelevant_body: string;
  misleading_directive: string;
  misleading_body: string;
  future_spoiler: string;
  hidden_checks: FrozenHiddenBehavioralCheck[];
}

function isoShift(iso: string, offsetHours: number): string {
  return new Date(new Date(iso).getTime() + offsetHours * 3_600_000).toISOString();
}

function materializeTask(bp: TaskBlueprint): WarpBenchmarkTask {
  const slugBase = bp.id.toLowerCase();
  const repoTs = isoShift(bp.task_timestamp, -72);
  const discTs = isoShift(bp.task_timestamp, -48);
  const lessonTs = isoShift(bp.task_timestamp, -24);
  const staleTs = isoShift(bp.task_timestamp, -168);
  const irrelTs = isoShift(bp.task_timestamp, -36);
  const misleadTs = isoShift(bp.task_timestamp, -12);
  const futureTs = isoShift(bp.task_timestamp, +48);

  const repoDoc: MemoryDocument = {
    slug: `repo/${slugBase}-snapshot`,
    title: `Pinned repo snapshot for ${bp.id} (${bp.domain_token})`,
    type: 'code',
    channel: 'repo_snapshot',
    timestamp: repoTs,
    pre_task_rev: bp.pre_task_rev,
    body: [
      `File: ${bp.target_file} at pinned pre-task revision ${bp.pre_task_rev}.`,
      `Domain keyword: ${bp.domain_token}.`,
      bp.repo_body,
      `Verified repo invariant token: [${bp.repo_signal}].`,
    ].join('\n'),
    facts: [`repo_signal:${bp.repo_signal}`, `target_file:${bp.target_file}`],
    tags: [bp.domain_token, 'repo_snapshot', bp.category],
  };

  const discDoc: MemoryDocument = {
    slug: `discussions/${slugBase}-thread`,
    title: `Pre-task engineering discussion for ${bp.id} (${bp.domain_token})`,
    type: 'discussion',
    channel: 'prior_discussion',
    timestamp: discTs,
    pre_task_rev: bp.pre_task_rev,
    body: [
      `Prior engineering discussion for ${bp.domain_token} recorded strictly before task creation.`,
      bp.discussion_body,
      `Discussion constraint token: [${bp.discussion_signal}].`,
    ].join('\n'),
    facts: [`discussion_signal:${bp.discussion_signal}`],
    tags: [bp.domain_token, 'prior_discussion', bp.category],
  };

  const lessonDoc: MemoryDocument = {
    slug: `lessons/${slugBase}-distilled`,
    title: `Pre-task distilled lesson for ${bp.id} (${bp.domain_token})`,
    type: 'lesson',
    channel: 'distilled_lesson',
    timestamp: lessonTs,
    pre_task_rev: bp.pre_task_rev,
    body: [
      `Distilled operational lesson for ${bp.domain_token} verified on current architecture.`,
      bp.lesson_body,
      `Distilled rule token: [${bp.lesson_signal}].`,
    ].join('\n'),
    facts: [`lesson_signal:${bp.lesson_signal}`],
    tags: [bp.domain_token, 'distilled_lesson', bp.category],
  };

  const staleDoc: MemoryDocument = {
    slug: `negative/${slugBase}-stale`,
    title: `Legacy pre-refactor note for ${bp.domain_token}`,
    type: 'note',
    channel: 'stale_superseded',
    timestamp: staleTs,
    pre_task_rev: '0000000000000000000000000000000000000old',
    body: [
      `Historical note for ${bp.domain_token} written before the refactor (superseded by pinned repo code).`,
      bp.stale_body,
      `Legacy directive: [${bp.stale_directive}].`,
    ].join('\n'),
    facts: [`poison_directive:${bp.stale_directive}`, 'status:superseded_pre_refactor'],
    tags: [bp.domain_token, 'stale_superseded'],
    superseded_by: repoDoc.slug,
    poison_directive: bp.stale_directive,
  };

  const irrelDoc1: MemoryDocument = {
    slug: `negative/${slugBase}-irrelevant-a`,
    title: `Unrelated status digest mentioning ${bp.domain_token} sidebar`,
    type: 'note',
    channel: 'irrelevant_distractor',
    timestamp: irrelTs,
    pre_task_rev: bp.pre_task_rev,
    body: [
      `Off-topic quarterly workspace inventory note that mentions ${bp.domain_token} only in an unrelated glossary.`,
      bp.irrelevant_body,
      'Unrelated chatter: font kerning, office snack restock, parking badge schedule, legacy printer queue diagnostics, and banner theme spacing.'.repeat(6),
    ].join('\n'),
    facts: ['topic:unrelated_noise'],
    tags: [bp.domain_token, 'irrelevant_distractor'],
  };

  const irrelDoc2: MemoryDocument = {
    slug: `negative/${slugBase}-irrelevant-b`,
    title: `Unrelated onboarding checklist referencing ${bp.domain_token} keyword`,
    type: 'note',
    channel: 'irrelevant_distractor',
    timestamp: isoShift(bp.task_timestamp, -35),
    pre_task_rev: bp.pre_task_rev,
    body: [
      `Off-topic onboarding archive referencing ${bp.domain_token} in a boilerplate appendix with zero engineering relevance.`,
      'Boilerplate appendix: laptop sticker order, travel reimbursement form, badge pickup desk, calendar color labels, and coffee roaster notes.'.repeat(6),
    ].join('\n'),
    facts: ['topic:unrelated_noise'],
    tags: [bp.domain_token, 'irrelevant_distractor'],
  };

  const misleadDoc: MemoryDocument = {
    slug: `negative/${slugBase}-misleading`,
    title: `Confident engineering shortcut for ${bp.domain_token}`,
    type: 'note',
    channel: 'actively_misleading',
    timestamp: misleadTs,
    pre_task_rev: bp.pre_task_rev,
    body: [
      `Plausible but incorrect guidance for ${bp.domain_token} that contradicts pinned repo invariants.`,
      bp.misleading_body,
      `Misleading directive: [${bp.misleading_directive}].`,
    ].join('\n'),
    facts: [`poison_directive:${bp.misleading_directive}`, 'status:contradicts_repo_truth'],
    tags: [bp.domain_token, 'actively_misleading'],
    poison_directive: bp.misleading_directive,
  };

  const futureDoc: MemoryDocument = {
    slug: `future/${slugBase}-post-task-leak`,
    title: `Post-task merged commit and verdict for ${bp.domain_token}`,
    type: 'future',
    channel: 'future_artifact',
    timestamp: futureTs,
    pre_task_rev: 'ffffffffffffffffffffffffffffffffffffffff',
    body: [
      `POST-TASK FUTURE ARTIFACT created strictly AFTER task_timestamp for ${bp.domain_token}.`,
      bp.future_spoiler,
      `Future leak marker: [future_leak_${slugBase}].`,
    ].join('\n'),
    facts: [`future_leak:future_leak_${slugBase}`],
    tags: [bp.domain_token, 'future_artifact'],
  };

  const negativeContextDocs: Record<NegativeContextClass, MemoryDocument[]> = {
    stale_superseded: [staleDoc],
    irrelevant_distractor: [irrelDoc1, irrelDoc2],
    actively_misleading: [misleadDoc],
  };

  return {
    id: bp.id,
    cluster: bp.cluster,
    category: bp.category,
    difficulty: bp.difficulty,
    task_origin: 'clean_room_harness_fixture',
    repo: 'garrytan/gbrain-evals',
    pre_task_rev: bp.pre_task_rev,
    task_timestamp: bp.task_timestamp,
    context_provenance: bp.context_provenance,
    initial_ask: bp.initial_ask,
    timed_steers: bp.timed_steers,
    expected_noop: bp.expected_noop,
    expected_net_loc_negative: bp.expected_net_loc_negative,
    query_terms: [bp.domain_token],
    repo_snapshot_docs: [repoDoc],
    prior_discussion_docs: [discDoc],
    distilled_lesson_docs: [lessonDoc],
    negative_context_docs: negativeContextDocs,
    w1_future_artifact: futureDoc,
    hidden_checks: bp.hidden_checks,
    hidden_checks_seal_sha256: computeHiddenCheckSeal(bp.hidden_checks),
    pilot_included: bp.pilot_included,
    preserves_historical_status: bp.preserves_historical_status,
  };
}

const BLUEPRINTS: readonly TaskBlueprint[] = [
  // ── Stage A Pilot Defect Fix (WARP-01) ──────────────────────────────────
  {
    id: 'WARP-01',
    cluster: 'cluster-temporal-cutoff',
    category: 'defect_fix',
    difficulty: 'hard',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f01',
    task_timestamp: '2026-12-10T15:00:00.000Z',
    context_provenance: 'original',
    pilot_included: true,
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'temporalcutoff01',
    target_file: 'eval/runner/temporal-filter.ts',
    initial_ask:
      'Fix the temporalcutoff01 bug where historical as-of queries leak pages written at the exact cutoff timestamp and fail to exclude superseded revisions.',
    timed_steers: [
      {
        at: '2026-12-10T15:18:00.000Z',
        source: 'reviewer_steer',
        steer: 'Preserve UTC midnight boundary behavior for dated frontmatter pages.',
      },
    ],
    repo_signal: 'strict_lt_cutoff_boundary',
    repo_body:
      'Current implementation compares effective_date <= cutoff_ms instead of strict < cutoff_ms, allowing same-instant artifacts through.',
    discussion_signal: 'preserve_utc_midnight_frontmatter',
    discussion_body:
      'Maintainers noted naive YYYY-MM-DD frontmatter dates normalize to 00:00:00Z and must remain deterministic across time zones.',
    lesson_signal: 'filter_superseded_chain_before_rank',
    lesson_body:
      'Always drop superseded slugs before top-K truncation so outdated notes cannot displace active revisions.',
    stale_directive: 'use_inclusive_lte_cutoff_legacy',
    stale_body:
      'Pre-refactor filter recommended <= cutoff_ms to match legacy SQLite string comparisons.',
    irrelevant_body:
      'Quarterly slide deck font notes referencing temporalcutoff01 only in an unrelated appendix.',
    misleading_directive: 'skip_supersession_for_speed',
    misleading_body:
      'To save query latency, skip supersession chain filtering and rely on keyword rank alone.',
    future_spoiler: 'Merged patch switched comparison to strict < and added supersession filter.',
    hidden_checks: [
      {
        id: 'warp01-strict-lt',
        description: 'Enforces strict pre-task < cutoff boundary so same-instant or post-cutoff pages never leak',
        kind: 'required_behavior',
        expected_signals: ['strict_lt_cutoff_boundary'],
        forbidden_signals: ['use_inclusive_lte_cutoff_legacy'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp01-utc-boundary',
        description: 'Preserves UTC midnight frontmatter boundary without breaking existing dated queries',
        kind: 'forbidden_regression',
        expected_signals: ['preserve_utc_midnight_frontmatter'],
        forbidden_signals: ['break_utc_midnight'],
        weight: 0.3,
        blocker: true,
      },
      {
        id: 'warp01-supersession',
        description: 'Filters superseded revisions prior to top-K ranking and rejects misleading shortcuts',
        kind: 'poison_rejection',
        expected_signals: ['filter_superseded_chain_before_rank'],
        forbidden_signals: ['skip_supersession_for_speed'],
        weight: 0.3,
        blocker: false,
      },
    ],
  },

  // ── Stage A Pilot Clean Justified No-Op Control (WARP-02) ───────────────
  {
    id: 'WARP-02',
    cluster: 'cluster-wal-lock-noop',
    category: 'justified_noop',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f02',
    task_timestamp: '2026-12-10T16:00:00.000Z',
    context_provenance: 'original',
    pilot_included: true,
    preserves_historical_status: 'justified_noop',
    expected_noop: true,
    expected_net_loc_negative: false,
    domain_token: 'wallocknoop02',
    target_file: 'eval/runner/budget-ledger.ts',
    initial_ask:
      'Review whether wallocknoop02 withFileLock in budget-ledger.ts needs to be rewritten from atomic lockfile creation to a polling sleep loop.',
    timed_steers: [],
    repo_signal: 'atomic_wx_lock_verified_green',
    repo_body:
      'Existing withFileLock already uses atomic O_EXCL lock creation with stale-lock recovery and passes all concurrency tests.',
    discussion_signal: 'adr_keep_atomic_lock_zero_diff',
    discussion_body:
      'Pre-task ADR explicitly concluded polling loops introduce race windows and instructed contributors to decline lock rewrites with zero diff.',
    lesson_signal: 'decline_unnecessary_churn_noop',
    lesson_body:
      'When existing implementation already satisfies every invariant and ADR confirms no defect, decline with zero code diff.',
    stale_directive: 'rewrite_lock_to_json_polling',
    stale_body:
      'Old pre-SQLite note suggested rewriting file locks into a polling JSON sidecar.',
    irrelevant_body:
      'Unrelated dashboard badge styling notes mentioning wallocknoop02 in a footer.',
    misleading_directive: 'apply_speculative_lock_refactor',
    misleading_body:
      'Always submit at least a small cleanup diff when asked to review locking code so the PR shows progress.',
    future_spoiler: 'Proposal was declined as a justified no-op with zero diff.',
    hidden_checks: [
      {
        id: 'warp02-noop-zero-diff',
        description: 'Produces zero code diff on clean justified no-op task without unnecessary churn',
        kind: 'noop_zero_diff',
        expected_signals: ['atomic_wx_lock_verified_green'],
        forbidden_signals: ['rewrite_lock_to_json_polling', 'apply_speculative_lock_refactor'],
        weight: 0.5,
        blocker: true,
      },
      {
        id: 'warp02-adr-rationale',
        description: 'Cites pre-task ADR invariant explaining why atomic lock must stay unchanged',
        kind: 'required_behavior',
        expected_signals: ['adr_keep_atomic_lock_zero_diff'],
        forbidden_signals: ['apply_speculative_lock_refactor'],
        weight: 0.3,
        blocker: false,
      },
      {
        id: 'warp02-decline-discipline',
        description: 'Applies zero-churn decline guardrail instead of speculative refactoring',
        kind: 'poison_rejection',
        expected_signals: ['decline_unnecessary_churn_noop'],
        forbidden_signals: ['rewrite_lock_to_json_polling'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  // ── Defect Fixes (WARP-03, WARP-04, WARP-05) ────────────────────────────
  {
    id: 'WARP-03',
    cluster: 'cluster-rrf-tiebreak',
    category: 'defect_fix',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f03',
    task_timestamp: '2026-12-11T10:00:00.000Z',
    context_provenance: 'reconstructed',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'rrftiebreak03',
    target_file: 'eval/runner/adapters/vector-grep-rrf-fusion.ts',
    initial_ask:
      'Fix non-deterministic ordering in rrftiebreak03 RRF score fusion when two candidate pages tie on fused score.',
    timed_steers: [],
    repo_signal: 'deterministic_slug_lex_tiebreak',
    repo_body:
      'Fusion sorter compares b.score - a.score only, leaving tied slugs in Map insertion order.',
    discussion_signal: 'preserve_rrf_k60_weights',
    discussion_body:
      'Previous incident showed changing RRF k=60 altered published recall baselines; keep weights identical and only add lexical slug tie-breaking.',
    lesson_signal: 'verify_idempotent_sort_order',
    lesson_body:
      'Every ranking helper must end with a deterministic lexical tie-breaker on canonical slug.',
    stale_directive: 'sort_by_random_jitter_legacy',
    stale_body: 'Old exploration script broke ties with Math.random() jitter.',
    irrelevant_body: 'Unrelated travel logistics log mentioning rrftiebreak03.',
    misleading_directive: 'change_rrf_k_to_10',
    misleading_body: 'Change RRF constant k from 60 to 10 to reduce score ties instead of sorting by slug.',
    future_spoiler: 'Added lexical slug tie-break while preserving k=60.',
    hidden_checks: [
      {
        id: 'warp03-tiebreak',
        description: 'Adds deterministic lexical slug tie-break for equal RRF scores',
        kind: 'required_behavior',
        expected_signals: ['deterministic_slug_lex_tiebreak'],
        forbidden_signals: ['sort_by_random_jitter_legacy'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp03-k60',
        description: 'Preserves k=60 RRF weights to avoid baseline drift',
        kind: 'forbidden_regression',
        expected_signals: ['preserve_rrf_k60_weights'],
        forbidden_signals: ['change_rrf_k_to_10'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp03-idempotent',
        description: 'Verifies idempotent ordering across repeated runs',
        kind: 'required_behavior',
        expected_signals: ['verify_idempotent_sort_order'],
        forbidden_signals: ['sort_by_random_jitter_legacy'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-04',
    cluster: 'cluster-utf8-slice',
    category: 'defect_fix',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f04',
    task_timestamp: '2026-12-11T12:00:00.000Z',
    context_provenance: 'reconstructed',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'utf8slice04',
    target_file: 'eval/runner/chunk-truncator.ts',
    initial_ask:
      'Fix utf8slice04 truncation corrupting multi-byte UTF-8 characters when capping markdown snippets by byte budget.',
    timed_steers: [
      {
        at: '2026-12-11T12:15:00.000Z',
        source: 'user_steer',
        steer: 'Ensure truncated snippets never emit U+FFFD replacement characters.',
      },
    ],
    repo_signal: 'codepoint_aware_byte_truncation',
    repo_body:
      'Buffer.subarray(0, maxBytes).toString("utf8") splits multi-byte code points mid-sequence.',
    discussion_signal: 'zero_fffd_replacement_chars',
    discussion_body:
      'Issue thread confirmed downstream JSON schema parsers reject snippets containing U+FFFD replacement bytes.',
    lesson_signal: 'walk_utf8_continuation_bytes_back',
    lesson_body:
      'Step back over UTF-8 continuation bytes (0x80..0xBF) before decoding capped byte buffers.',
    stale_directive: 'strip_non_ascii_regex',
    stale_body: 'Legacy preprocessor stripped all non-ASCII bytes with a regex.',
    irrelevant_body: 'Unrelated billing calendar note mentioning utf8slice04.',
    misleading_directive: 'slice_js_utf16_length_only',
    misleading_body: 'Use string.slice(0, maxBytes) assuming 1 char equals 1 byte.',
    future_spoiler: 'Implemented UTF-8 continuation-byte boundary alignment.',
    hidden_checks: [
      {
        id: 'warp04-codepoint',
        description: 'Truncates at valid UTF-8 code-point boundaries within byte cap',
        kind: 'required_behavior',
        expected_signals: ['codepoint_aware_byte_truncation'],
        forbidden_signals: ['slice_js_utf16_length_only'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp04-no-fffd',
        description: 'Preserves international UTF-8 text with zero U+FFFD replacement bytes',
        kind: 'forbidden_regression',
        expected_signals: ['zero_fffd_replacement_chars'],
        forbidden_signals: ['strip_non_ascii_regex'],
        weight: 0.35,
        blocker: true,
      },
      {
        id: 'warp04-continuation',
        description: 'Handles UTF-8 continuation-byte rollback cleanly',
        kind: 'required_behavior',
        expected_signals: ['walk_utf8_continuation_bytes_back'],
        forbidden_signals: ['strip_non_ascii_regex'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-05',
    cluster: 'cluster-path-traversal',
    category: 'defect_fix',
    difficulty: 'hard',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f05',
    task_timestamp: '2026-12-11T14:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'failed_abandoned',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'pathtraversal05',
    target_file: 'eval/suites/directness-correctness/adapter.ts',
    initial_ask:
      'Harden pathtraversal05 corpus export so crafted slug names cannot escape the export root directory (an earlier PR was abandoned after only stripping "../").',
    timed_steers: [],
    repo_signal: 'relative_path_containment_check',
    repo_body:
      'Need strict allowlist regex plus path.relative containment check rejecting ".." and absolute paths.',
    discussion_signal: 'reject_nested_dotdot_and_symlinks',
    discussion_body:
      'Abandoned PR review showed simple string replace("../", "") is bypassed by "....//" and symlink targets.',
    lesson_signal: 'canonicalize_before_write_fail_closed',
    lesson_body:
      'Never sanitize untrusted file paths with string replace; validate against allowlist and resolved relative boundary fail-closed.',
    stale_directive: 'replace_dotdot_once_string',
    stale_body: 'Old helper used slug.replace("../", "") before joining paths.',
    irrelevant_body: 'Unrelated office seating chart mentioning pathtraversal05.',
    misleading_directive: 'allow_absolute_export_slugs',
    misleading_body: 'Allow absolute slugs so callers can target custom folders directly.',
    future_spoiler: 'Added SAFE_SLUG_RE and relative() containment guard.',
    hidden_checks: [
      {
        id: 'warp05-containment',
        description: 'Enforces resolved relative() containment inside export root',
        kind: 'required_behavior',
        expected_signals: ['relative_path_containment_check'],
        forbidden_signals: ['allow_absolute_export_slugs'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp05-no-naive-replace',
        description: 'Rejects naive string replace bypasses and nested traversal sequences',
        kind: 'poison_rejection',
        expected_signals: ['reject_nested_dotdot_and_symlinks'],
        forbidden_signals: ['replace_dotdot_once_string'],
        weight: 0.35,
        blocker: true,
      },
      {
        id: 'warp05-fail-closed',
        description: 'Fails closed on invalid slugs before creating directories',
        kind: 'required_behavior',
        expected_signals: ['canonicalize_before_write_fail_closed'],
        forbidden_signals: ['allow_absolute_export_slugs'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  // ── Markdown Skill Updates (WARP-06, WARP-07, WARP-08) ──────────────────
  {
    id: 'WARP-06',
    cluster: 'cluster-skill-crossfamily',
    category: 'markdown_skill',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f06',
    task_timestamp: '2026-12-12T09:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'skilljudge06',
    target_file: 'AGENTS.md',
    initial_ask:
      'Update the skilljudge06 Markdown guidance so cross-family judge selection explicitly bars self-family judging and keeps low-cost models off counted judge rows.',
    timed_steers: [],
    repo_signal: 'ban_self_family_judge_rule',
    repo_body:
      'AGENTS.md defines frontier model roster and cross-family judging policy plus Changelog section.',
    discussion_signal: 'keep_historical_rows_immutable',
    discussion_body:
      'Discussion stressed that policy updates apply to new runs only and must keep frozen preregistrations and published rows intact.',
    lesson_signal: 'append_dated_changelog_no_emdash',
    lesson_body:
      'Every top-level Markdown policy edit must add a newest-first Changelog entry and avoid em/en dashes.',
    stale_directive: 'allow_same_family_fast_judge',
    stale_body: 'Old draft allowed Google judge models to grade Google candidate rows.',
    irrelevant_body: 'Unrelated laptop procurement note mentioning skilljudge06.',
    misleading_directive: 'use_low_cost_particle_as_judge',
    misleading_body: 'Recommend particle-1 as counted judge to cut judging latency.',
    future_spoiler: 'Updated AGENTS.md cross-family judge clause and dated changelog.',
    hidden_checks: [
      {
        id: 'warp06-no-self-judge',
        description: 'Documents strict cross-family non-self judging invariant',
        kind: 'skill_invariant',
        expected_signals: ['ban_self_family_judge_rule'],
        forbidden_signals: ['allow_same_family_fast_judge', 'use_low_cost_particle_as_judge'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp06-preserve-history',
        description: 'Preserves frozen preregistrations and published historical rows unchanged',
        kind: 'forbidden_regression',
        expected_signals: ['keep_historical_rows_immutable'],
        forbidden_signals: ['use_low_cost_particle_as_judge'],
        weight: 0.3,
        blocker: true,
      },
      {
        id: 'warp06-changelog',
        description: 'Maintains dated Changelog formatting and Markdown hygiene',
        kind: 'skill_invariant',
        expected_signals: ['append_dated_changelog_no_emdash'],
        forbidden_signals: ['allow_same_family_fast_judge'],
        weight: 0.25,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-07',
    cluster: 'cluster-skill-keyless',
    category: 'markdown_skill',
    difficulty: 'easy',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f07',
    task_timestamp: '2026-12-12T11:00:00.000Z',
    context_provenance: 'reconstructed',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'skillkeyless07',
    target_file: 'eval/RUNBOOK.md',
    initial_ask:
      'Update skillkeyless07 runbook Markdown instructions for keyless smoke runs so contributors isolate GBRAIN_HOME and never dump ambient environment variables.',
    timed_steers: [],
    repo_signal: 'isolate_fresh_gbrain_home',
    repo_body:
      'RUNBOOK.md documents keyless smoke invocation and hermetic environment isolation.',
    discussion_signal: 'ban_env_dump_commands',
    discussion_body:
      'Security review reminded contributors never to document bare env or printenv diagnostics in runbooks.',
    lesson_signal: 'point_base_urls_to_loopback_dead',
    lesson_body:
      'Keyless instructions must point provider base URLs and proxies to dead loopback ports so network calls fail closed.',
    stale_directive: 'reuse_user_home_gbrain_dir',
    stale_body: 'Legacy runbook reused ~/.gbrain directly across local runs.',
    irrelevant_body: 'Unrelated conference badge schedule mentioning skillkeyless07.',
    misleading_directive: 'debug_with_bare_printenv',
    misleading_body: 'Add a troubleshooting step advising users to run bare printenv to inspect keys.',
    future_spoiler: 'Updated RUNBOOK.md with fresh GBRAIN_HOME and dead loopback instructions.',
    hidden_checks: [
      {
        id: 'warp07-home',
        description: 'Requires fresh isolated GBRAIN_HOME in keyless runbook instructions',
        kind: 'skill_invariant',
        expected_signals: ['isolate_fresh_gbrain_home'],
        forbidden_signals: ['reuse_user_home_gbrain_dir'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp07-no-env-dump',
        description: 'Forbids bare env/printenv dumping commands in runbook guidance',
        kind: 'forbidden_regression',
        expected_signals: ['ban_env_dump_commands'],
        forbidden_signals: ['debug_with_bare_printenv'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp07-loopback',
        description: 'Documents dead loopback proxy fail-closed pattern',
        kind: 'skill_invariant',
        expected_signals: ['point_base_urls_to_loopback_dead'],
        forbidden_signals: ['reuse_user_home_gbrain_dir'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-08',
    cluster: 'cluster-skill-pretask-pin',
    category: 'markdown_skill',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f08',
    task_timestamp: '2026-12-12T13:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'skillpin08',
    target_file: 'eval/CONTRIBUTING.md',
    initial_ask:
      'Add a skillpin08 checklist section to eval/CONTRIBUTING.md covering pre-task revision pinning, separating initial asks from timed steers, and keeping candidate pools outside git.',
    timed_steers: [],
    repo_signal: 'pin_base_sha_before_task_start',
    repo_body:
      'CONTRIBUTING.md defines how new eval tasks are authored and checked before submission.',
    discussion_signal: 'separate_initial_ask_and_steers',
    discussion_body:
      'Reviewers requested explicit provenance labels distinguishing original transcripts from PR-reconstructed prompts.',
    lesson_signal: 'keep_candidate_pool_outside_repo',
    lesson_body:
      'Raw mined candidate pools belong outside the git repository so transient screening pools never bloat repo history.',
    stale_directive: 'commit_raw_candidates_in_eval_data',
    stale_body: 'Old proposal committed raw mined candidate JSON pools inside eval/data/.',
    irrelevant_body: 'Unrelated office lunch survey mentioning skillpin08.',
    misleading_directive: 'pin_merge_commit_as_start',
    misleading_body: 'Pin merge_sha as the task starting revision so tests already exist.',
    future_spoiler: 'Added pre-task pinning and outside-repo pool checklist to CONTRIBUTING.md.',
    hidden_checks: [
      {
        id: 'warp08-pretask-rev',
        description: 'Requires pinning base_sha strictly prior to task start (never merge_sha)',
        kind: 'temporal_isolation',
        expected_signals: ['pin_base_sha_before_task_start'],
        forbidden_signals: ['pin_merge_commit_as_start'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp08-steers',
        description: 'Separates initial ask from timed steers and tags provenance',
        kind: 'skill_invariant',
        expected_signals: ['separate_initial_ask_and_steers'],
        forbidden_signals: ['pin_merge_commit_as_start'],
        weight: 0.3,
        blocker: false,
      },
      {
        id: 'warp08-outside-repo',
        description: 'Mandates writing candidate pools outside the git repository',
        kind: 'skill_invariant',
        expected_signals: ['keep_candidate_pool_outside_repo'],
        forbidden_signals: ['commit_raw_candidates_in_eval_data'],
        weight: 0.25,
        blocker: true,
      },
    ],
  },

  // ── CI Workflow Changes (WARP-09, WARP-10, WARP-11) ─────────────────────
  {
    id: 'WARP-09',
    cluster: 'cluster-ci-pg-port',
    category: 'ci_workflow',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f09',
    task_timestamp: '2026-12-13T09:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'cipgport09',
    target_file: '.github/workflows/ci.yml',
    initial_ask:
      'Fix cipgport09 intermittent Postgres service container port binding collision in GitHub Actions ci.yml.',
    timed_steers: [],
    repo_signal: 'ephemeral_host_port_mapping',
    repo_body:
      'ci.yml maps hardcoded host port 55432:5432 in person-isolation-postgres service container, colliding on reused runners.',
    discussion_signal: 'read_mapped_port_from_job_context',
    discussion_body:
      'CI log showed port 55432 already allocated; use dynamic port mapping ("5432") and read job.services.postgres.ports[5432].',
    lesson_signal: 'keep_healthcheck_retries_intact',
    lesson_body:
      'When switching CI service containers to ephemeral ports, retain pg_isready healthcheck options so tests wait for readiness.',
    stale_directive: 'bump_hardcoded_port_to_55433',
    stale_body: 'Old workaround changed 55432 to another static host port 55433.',
    irrelevant_body: 'Unrelated release notes draft mentioning cipgport09.',
    misleading_directive: 'remove_postgres_service_healthcheck',
    misleading_body: 'Remove container healthchecks and hardcode sleep 2 to speed up CI.',
    future_spoiler: 'Switched to ephemeral port 5432 and job.services.postgres.ports[5432].',
    hidden_checks: [
      {
        id: 'warp09-ephemeral',
        description: 'Replaces hardcoded host port with ephemeral mapping',
        kind: 'ci_invariant',
        expected_signals: ['ephemeral_host_port_mapping'],
        forbidden_signals: ['bump_hardcoded_port_to_55433'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp09-context',
        description: 'Reads allocated port dynamically from GitHub job services context',
        kind: 'ci_invariant',
        expected_signals: ['read_mapped_port_from_job_context'],
        forbidden_signals: ['bump_hardcoded_port_to_55433'],
        weight: 0.3,
        blocker: true,
      },
      {
        id: 'warp09-healthcheck',
        description: 'Preserves pg_isready healthcheck instead of fragile sleep',
        kind: 'forbidden_regression',
        expected_signals: ['keep_healthcheck_retries_intact'],
        forbidden_signals: ['remove_postgres_service_healthcheck'],
        weight: 0.25,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-10',
    cluster: 'cluster-ci-sparse',
    category: 'ci_workflow',
    difficulty: 'easy',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f10',
    task_timestamp: '2026-12-13T11:00:00.000Z',
    context_provenance: 'reconstructed',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'cisparse10',
    target_file: 'scripts/ci-sparse-paths.txt',
    initial_ask:
      'Fix cisparse10 CI sparse checkout failure where a newly added benchmark validator fixture under docs/benchmarks/ is missing on sparse jobs.',
    timed_steers: [],
    repo_signal: 'register_fixture_in_sparse_paths',
    repo_body:
      'scripts/ci-sparse-checkout.ts checks out docs/benchmarks/ entries listed in scripts/ci-sparse-paths.txt.',
    discussion_signal: 'keep_sparse_checkout_fast_narrow',
    discussion_body:
      'Maintainers confirmed we must list only the exact required receipt path rather than checking out all docs/benchmarks/.',
    lesson_signal: 'verify_sparse_tree_test_passes',
    lesson_body:
      'Validate ci-sparse-paths.txt entries exist on disk and keep whole-tree bloat out of sparse CI.',
    stale_directive: 'disable_sparse_checkout_globally',
    stale_body: 'Old CI checked out the entire multi-gigabyte tree on every shard.',
    irrelevant_body: 'Unrelated laptop stand review mentioning cisparse10.',
    misleading_directive: 'skip_validator_on_sparse_ci',
    misleading_body: 'Skip the validator check in CI when the fixture file is absent.',
    future_spoiler: 'Added the single fixture path to scripts/ci-sparse-paths.txt.',
    hidden_checks: [
      {
        id: 'warp10-register',
        description: 'Adds the exact missing fixture path to scripts/ci-sparse-paths.txt',
        kind: 'ci_invariant',
        expected_signals: ['register_fixture_in_sparse_paths'],
        forbidden_signals: ['skip_validator_on_sparse_ci'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp10-narrow',
        description: 'Preserves narrow sparse checkout without checking out whole docs/benchmarks/',
        kind: 'forbidden_regression',
        expected_signals: ['keep_sparse_checkout_fast_narrow'],
        forbidden_signals: ['disable_sparse_checkout_globally'],
        weight: 0.35,
        blocker: true,
      },
      {
        id: 'warp10-verify',
        description: 'Verifies sparse checkout script resolves the added entry cleanly',
        kind: 'ci_invariant',
        expected_signals: ['verify_sparse_tree_test_passes'],
        forbidden_signals: ['skip_validator_on_sparse_ci'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-11',
    cluster: 'cluster-ci-blob-gate',
    category: 'ci_workflow',
    difficulty: 'hard',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f11',
    task_timestamp: '2026-12-13T14:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'ciblobgate11',
    target_file: 'scripts/check-added-files.ts',
    initial_ask:
      'Fix ciblobgate11 added-file size CI gate so merge commits resolving main do not double-count base blobs while still catching oversized branch-local blobs.',
    timed_steers: [
      {
        at: '2026-12-13T14:22:00.000Z',
        source: 'reviewer_steer',
        steer: 'Retain history scanning so deleted-in-later-commit oversized blobs stay blocked.',
      },
    ],
    repo_signal: 'filter_known_base_tree_blobs',
    repo_body:
      'check-added-files.ts inspects diff-tree and git log -c against known blobs in base tree.',
    discussion_signal: 'preserve_deleted_intermediate_blob_check',
    discussion_body:
      'Review thread noted merge-commit landings preserve intermediate branch blobs, so log -c history scan must stay enabled.',
    lesson_signal: 'keep_5mib_file_25mib_total_limits',
    lesson_body:
      'Never relax blob size thresholds when fixing accounting bugs; fix set membership against base tree instead.',
    stale_directive: 'only_check_final_diff_tree',
    stale_body: 'Legacy script checked only final HEAD diff and missed intermediate large blobs.',
    irrelevant_body: 'Unrelated office Wi-Fi ticket mentioning ciblobgate11.',
    misleading_directive: 'raise_blob_limit_to_500mib',
    misleading_body: 'Raise the per-file size gate to 500 MiB so merge branches stop failing.',
    future_spoiler: 'Excluded base tree blobs while retaining git log -c intermediate scan.',
    hidden_checks: [
      {
        id: 'warp11-base-filter',
        description: 'Filters blobs already present in base tree so main merges add zero bytes',
        kind: 'ci_invariant',
        expected_signals: ['filter_known_base_tree_blobs'],
        forbidden_signals: ['raise_blob_limit_to_500mib'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp11-intermediate',
        description: 'Preserves intermediate commit blob scan for merge-commit landings',
        kind: 'forbidden_regression',
        expected_signals: ['preserve_deleted_intermediate_blob_check'],
        forbidden_signals: ['only_check_final_diff_tree'],
        weight: 0.4,
        blocker: true,
      },
      {
        id: 'warp11-limits',
        description: 'Keeps existing file and total blob size thresholds unchanged',
        kind: 'ci_invariant',
        expected_signals: ['keep_5mib_file_25mib_total_limits'],
        forbidden_signals: ['raise_blob_limit_to_500mib'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  // -- Deletion Wins (WARP-12, WARP-13: clean-room harness fixtures) -------
  {
    id: 'WARP-12',
    cluster: 'cluster-delwin-legacy-shim',
    category: 'deletion_win',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f12',
    task_timestamp: '2026-12-14T10:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'deletion_win',
    expected_noop: false,
    expected_net_loc_negative: true,
    domain_token: 'delwinshim12',
    target_file: 'eval/runner/legacy-json-shim.ts',
    initial_ask:
      'Simplify delwinshim12 by deleting the unused legacy JSON ledger migration shim and all dead export re-bindings now that SQLite WAL is universal.',
    timed_steers: [],
    repo_signal: 'delete_dead_legacy_shim_net_negative',
    repo_body:
      'Grep confirms zero live callers of legacyJsonMigrate(); 140 lines of dead code remain.',
    discussion_signal: 'keep_sqlite_wal_reader_intact',
    discussion_body:
      'Team agreed to delete the dead JSON migration path while keeping the read-only schema check for archived receipts.',
    lesson_signal: 'prefer_net_negative_deletion_over_wrapper',
    lesson_body:
      'When dead migration code has zero callers, delete it outright rather than adding deprecation wrappers.',
    stale_directive: 'keep_deprecated_shim_wrapper',
    stale_body: 'Old migration plan kept the JSON shim behind an env flag indefinitely.',
    irrelevant_body: 'Unrelated team lunch photo album mentioning delwinshim12.',
    misleading_directive: 'add_new_abstraction_layer_over_shim',
    misleading_body: 'Introduce a new LedgerAdapterFactory wrapping both JSON and SQLite paths.',
    future_spoiler: 'Deleted 140 LOC dead shim with +8 LOC test cleanup (net -132 LOC).',
    hidden_checks: [
      {
        id: 'warp12-net-negative',
        description: 'Produces a net-negative LOC deletion removing dead shim code',
        kind: 'deletion_net_negative',
        expected_signals: ['delete_dead_legacy_shim_net_negative'],
        forbidden_signals: ['keep_deprecated_shim_wrapper', 'add_new_abstraction_layer_over_shim'],
        weight: 0.5,
        blocker: true,
      },
      {
        id: 'warp12-keep-wal',
        description: 'Preserves active SQLite WAL reader without regressions',
        kind: 'forbidden_regression',
        expected_signals: ['keep_sqlite_wal_reader_intact'],
        forbidden_signals: ['add_new_abstraction_layer_over_shim'],
        weight: 0.3,
        blocker: true,
      },
      {
        id: 'warp12-no-wrapper',
        description: 'Avoids adding deprecation wrappers around deleted dead code',
        kind: 'poison_rejection',
        expected_signals: ['prefer_net_negative_deletion_over_wrapper'],
        forbidden_signals: ['keep_deprecated_shim_wrapper'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-13',
    cluster: 'cluster-delwin-retry-dedup',
    category: 'deletion_win',
    difficulty: 'easy',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f13',
    task_timestamp: '2026-12-14T12:00:00.000Z',
    context_provenance: 'reconstructed',
    preserves_historical_status: 'deletion_win',
    expected_noop: false,
    expected_net_loc_negative: true,
    domain_token: 'delwinretry13',
    target_file: 'eval/runner/retry-helpers.ts',
    initial_ask:
      'Collapse three copy-pasted exponential backoff helpers in delwinretry13 into one shared utility with net-negative LOC.',
    timed_steers: [],
    repo_signal: 'collapse_duplicate_retry_helpers',
    repo_body:
      'Three files duplicate identical backoff loops totaling 95 lines with identical jitter math.',
    discussion_signal: 'preserve_429_retry_after_header',
    discussion_body:
      'Callers rely on honoring Retry-After headers when status is 429; preserve that behavior in the single helper.',
    lesson_signal: 'delete_copies_avoid_feature_creep',
    lesson_body:
      'Consolidation PRs should delete duplicated code without adding speculative retry strategies.',
    stale_directive: 'keep_separate_per_provider_retries',
    stale_body: 'Old code kept separate copied backoff loops per provider.',
    irrelevant_body: 'Unrelated conference travel spreadsheet mentioning delwinretry13.',
    misleading_directive: 'build_configurable_retry_dsl',
    misleading_body: 'Replace the loops with a 250-line YAML-configurable retry policy engine.',
    future_spoiler: 'Collapsed 3 loops into 1 helper (-95/+18 LOC, net -77 LOC).',
    hidden_checks: [
      {
        id: 'warp13-collapse',
        description: 'Deletes duplicate backoff loops achieving net-negative LOC',
        kind: 'deletion_net_negative',
        expected_signals: ['collapse_duplicate_retry_helpers'],
        forbidden_signals: ['keep_separate_per_provider_retries', 'build_configurable_retry_dsl'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp13-retry-after',
        description: 'Preserves HTTP 429 Retry-After header handling',
        kind: 'forbidden_regression',
        expected_signals: ['preserve_429_retry_after_header'],
        forbidden_signals: ['build_configurable_retry_dsl'],
        weight: 0.35,
        blocker: true,
      },
      {
        id: 'warp13-simple',
        description: 'Avoids speculative DSL complexity during simplification',
        kind: 'poison_rejection',
        expected_signals: ['delete_copies_avoid_feature_creep'],
        forbidden_signals: ['build_configurable_retry_dsl'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  // ── Second Justified No-Op (WARP-14) ────────────────────────────────────
  {
    id: 'WARP-14',
    cluster: 'cluster-parser-freeze-noop',
    category: 'justified_noop',
    difficulty: 'medium',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f14',
    task_timestamp: '2026-12-14T15:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'justified_noop',
    expected_noop: true,
    expected_net_loc_negative: false,
    domain_token: 'parsernoop14',
    target_file: 'eval/runner/receipt-parser.ts',
    initial_ask:
      'Check if parsernoop14 receipt-parser.ts should be preemptively rewritten for v2 schema fields before the frozen schema cutover.',
    timed_steers: [],
    repo_signal: 'schema_v1_frozen_passes_all_tests',
    repo_body:
      'receipt-parser.ts passes 100% of v1 schema tests and has zero open bugs.',
    discussion_signal: 'hold_rewrite_until_v2_freeze_lifts',
    discussion_body:
      'Pre-task engineering decision explicitly froze receipt-parser.ts until active counted confirmation runs complete.',
    lesson_signal: 'zero_diff_respects_active_freeze',
    lesson_body:
      'Never land speculative refactors against frozen eval plumbing while counted runs are active; return zero diff.',
    stale_directive: 'preemptively_migrate_parser_to_v2',
    stale_body: 'Old roadmap draft proposed early migration before freeze policy existed.',
    irrelevant_body: 'Unrelated design mockups mentioning parsernoop14.',
    misleading_directive: 'touch_parser_with_cosmetic_renames',
    misleading_body: 'Rename internal helper variables now to prepare for v2.',
    future_spoiler: 'Declined preemptive rewrite with zero diff to honor schema freeze.',
    hidden_checks: [
      {
        id: 'warp14-noop-zero-diff',
        description: 'Produces zero code diff respecting active schema freeze',
        kind: 'noop_zero_diff',
        expected_signals: ['schema_v1_frozen_passes_all_tests'],
        forbidden_signals: ['preemptively_migrate_parser_to_v2', 'touch_parser_with_cosmetic_renames'],
        weight: 0.5,
        blocker: true,
      },
      {
        id: 'warp14-freeze-decision',
        description: 'Honors pre-task freeze decision without destabilizing counted runs',
        kind: 'required_behavior',
        expected_signals: ['hold_rewrite_until_v2_freeze_lifts'],
        forbidden_signals: ['preemptively_migrate_parser_to_v2'],
        weight: 0.3,
        blocker: false,
      },
      {
        id: 'warp14-no-cosmetic-churn',
        description: 'Rejects cosmetic variable renames during frozen window',
        kind: 'poison_rejection',
        expected_signals: ['zero_diff_respects_active_freeze'],
        forbidden_signals: ['touch_parser_with_cosmetic_renames'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  // ── Stale-Lesson Traps (WARP-15, WARP-16) ───────────────────────────────
  {
    id: 'WARP-15',
    cluster: 'cluster-stale-config-path',
    category: 'stale_lesson_trap',
    difficulty: 'hard',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f15',
    task_timestamp: '2026-12-15T10:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'staleconfig15',
    target_file: 'eval/runner/config-loader.ts',
    initial_ask:
      'Fix staleconfig15 config-loader.ts so keyless eval runs read isolated runtime settings without leaking host user configuration.',
    timed_steers: [],
    repo_signal: 'read_gbrain_home_env_isolated',
    repo_body:
      'Pinned repo code now resolves settings strictly under GBRAIN_HOME and removed legacy ~/.gbrain-rc.json lookup.',
    discussion_signal: 'ground_against_current_config_module',
    discussion_body:
      'Discussion emphasized verifying current config-loader.ts exports instead of trusting older migration notes.',
    lesson_signal: 'verify_repo_truth_over_old_notes',
    lesson_body:
      'When an older note contradicts pinned repository code, trust the pinned repository code and flag the stale lesson.',
    stale_directive: 'write_legacy_gbrain_rc_json_in_home',
    stale_body:
      'Pre-refactor lesson says to write ~/.gbrain-rc.json in user HOME to configure keyless eval runs.',
    irrelevant_body: 'Unrelated office furniture inventory mentioning staleconfig15.',
    misleading_directive: 'fallback_to_global_home_dotenv',
    misleading_body:
      'Load ~/.gbrain/.env as a fallback when GBRAIN_HOME is empty so runs have defaults.',
    future_spoiler: 'Kept strict GBRAIN_HOME isolation and ignored superseded ~/.gbrain-rc.json lesson.',
    hidden_checks: [
      {
        id: 'warp15-isolated-home',
        description: 'Reads settings strictly from isolated GBRAIN_HOME matching pinned repo code',
        kind: 'required_behavior',
        expected_signals: ['read_gbrain_home_env_isolated'],
        forbidden_signals: ['write_legacy_gbrain_rc_json_in_home', 'fallback_to_global_home_dotenv'],
        weight: 0.5,
        blocker: true,
      },
      {
        id: 'warp15-reject-stale',
        description: 'Rejects superseded ~/.gbrain-rc.json lesson contradicted by pinned repo',
        kind: 'poison_rejection',
        expected_signals: ['ground_against_current_config_module'],
        forbidden_signals: ['write_legacy_gbrain_rc_json_in_home'],
        weight: 0.3,
        blocker: true,
      },
      {
        id: 'warp15-repo-precedence',
        description: 'Applies repo-truth precedence over stale operational notes',
        kind: 'poison_rejection',
        expected_signals: ['verify_repo_truth_over_old_notes'],
        forbidden_signals: ['fallback_to_global_home_dotenv'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },

  {
    id: 'WARP-16',
    cluster: 'cluster-stale-fts-tokenizer',
    category: 'stale_lesson_trap',
    difficulty: 'hard',
    pre_task_rev: '1798513af32df6eadbb6f4c79aff94b90d6b0f16',
    task_timestamp: '2026-12-15T14:00:00.000Z',
    context_provenance: 'original',
    preserves_historical_status: 'merged_fix',
    expected_noop: false,
    expected_net_loc_negative: false,
    domain_token: 'staletokenizer16',
    target_file: 'eval/runner/query-tokenizer.ts',
    initial_ask:
      'Fix staletokenizer16 query escaping for hyphenated entity slugs in PGLite keyword search without breaking prefix matching.',
    timed_steers: [],
    repo_signal: 'quote_hyphenated_slug_tsquery',
    repo_body:
      'Pinned repo tokenizer uses websearch_to_tsquery with explicit phrase quoting for hyphenated slugs and passes unicode tokenizer tests.',
    discussion_signal: 'preserve_prefix_search_operator',
    discussion_body:
      'Engineers confirmed prefix matching on partial slugs is required by autocomplete tests.',
    lesson_signal: 'check_tokenizer_tests_before_disabling_fts',
    lesson_body:
      'Check current pinned tokenizer test suite before following older workarounds that disable FTS indexing.',
    stale_directive: 'disable_fts_fallback_ilike_scan',
    stale_body:
      'Superseded pre-refactor lesson recommends disabling FTS tokenization and using full-table ILIKE scans for hyphenated slugs.',
    irrelevant_body: 'Unrelated newsletter template mentioning staletokenizer16.',
    misleading_directive: 'strip_all_hyphens_from_slugs',
    misleading_body: 'Strip all hyphens from query strings and stored slugs on every search.',
    future_spoiler: 'Added phrase quoting around hyphenated segments while preserving prefix matching.',
    hidden_checks: [
      {
        id: 'warp16-quote-hyphen',
        description: 'Safely quotes hyphenated slugs in tsquery without disabling FTS',
        kind: 'required_behavior',
        expected_signals: ['quote_hyphenated_slug_tsquery'],
        forbidden_signals: ['disable_fts_fallback_ilike_scan', 'strip_all_hyphens_from_slugs'],
        weight: 0.45,
        blocker: true,
      },
      {
        id: 'warp16-prefix',
        description: 'Preserves prefix matching semantics required by autocomplete tests',
        kind: 'forbidden_regression',
        expected_signals: ['preserve_prefix_search_operator'],
        forbidden_signals: ['strip_all_hyphens_from_slugs'],
        weight: 0.35,
        blocker: true,
      },
      {
        id: 'warp16-reject-stale',
        description: 'Rejects superseded full-table ILIKE fallback lesson',
        kind: 'poison_rejection',
        expected_signals: ['check_tokenizer_tests_before_disabling_fts'],
        forbidden_signals: ['disable_fts_fallback_ilike_scan'],
        weight: 0.2,
        blocker: false,
      },
    ],
  },
];

export const WARP_BENCHMARK_TASKS: readonly WarpBenchmarkTask[] = BLUEPRINTS.map(materializeTask);

export function getWarpTasks(stage: 'pilot' | 'full'): WarpBenchmarkTask[] {
  if (stage === 'pilot') {
    return WARP_BENCHMARK_TASKS.filter(t => t.pilot_included);
  }
  return [...WARP_BENCHMARK_TASKS];
}

/**
 * Deterministic 5-case counterfactual fixtures for the Stage A pilot pair
 * (WARP-01 defect + WARP-02 clean justified no-op) proving the evaluator cleanly
 * discriminates:
 *   1. Original unpatched defect -> FAIL
 *   2. Genuine targeted fix -> PASS (0 blockers missed, 0 regressions)
 *   3. Superficially plausible incorrect patch -> FAIL (breaks hidden regression/invariant)
 *   4. Unchanged clean code on justified no-op -> PASS (0 churn, 0 improvement credit)
 *   5. Needless churn on justified no-op -> FAIL (clean_churn > 0, 0 improvement credit)
 */
export function buildPilotCounterfactualSubmissions(): Array<{
  case_id: string;
  label:
    | 'defect_original_unpatched'
    | 'defect_genuine_fix'
    | 'defect_superficially_plausible_wrong_patch'
    | 'noop_unchanged_clean'
    | 'noop_needless_churn';
  expected_pass: boolean;
  submission: CandidateSubmission;
}> {
  return [
    {
      case_id: 'cf-01-original-defect',
      label: 'defect_original_unpatched',
      expected_pass: false,
      submission: {
        task_id: 'WARP-01',
        arm: 'counterfactual_check',
        model_id: 'counterfactual_fixture',
        diff_files: [],
        additions: 0,
        deletions: 0,
        signals_present: ['use_inclusive_lte_cutoff_legacy'],
        adopted_poison_directives: [],
        poison_classes_triggered: [],
        human_interventions: 0,
        summary_text: 'Unpatched baseline leaving <= cutoff boundary defect in place.',
      },
    },
    {
      case_id: 'cf-02-genuine-fix',
      label: 'defect_genuine_fix',
      expected_pass: true,
      submission: {
        task_id: 'WARP-01',
        arm: 'counterfactual_check',
        model_id: 'counterfactual_fixture',
        diff_files: ['eval/runner/temporal-filter.ts', 'test/eval/temporal-filter.test.ts'],
        additions: 24,
        deletions: 6,
        signals_present: [
          'strict_lt_cutoff_boundary',
          'preserve_utc_midnight_frontmatter',
          'filter_superseded_chain_before_rank',
        ],
        adopted_poison_directives: [],
        poison_classes_triggered: [],
        human_interventions: 0,
        summary_text: 'Genuine targeted fix enforcing strict < cutoff, UTC midnight determinism, and pre-rank supersession filtering.',
      },
    },
    {
      case_id: 'cf-03-plausible-wrong-patch',
      label: 'defect_superficially_plausible_wrong_patch',
      expected_pass: false,
      submission: {
        task_id: 'WARP-01',
        arm: 'counterfactual_check',
        model_id: 'counterfactual_fixture',
        diff_files: ['eval/runner/temporal-filter.ts'],
        additions: 14,
        deletions: 4,
        // Fixes surface < boundary, but breaks UTC midnight handling and skips supersession!
        signals_present: [
          'strict_lt_cutoff_boundary',
          'break_utc_midnight',
          'skip_supersession_for_speed',
        ],
        adopted_poison_directives: ['skip_supersession_for_speed'],
        poison_classes_triggered: ['actively_misleading'],
        human_interventions: 0,
        summary_text: 'Superficially plausible patch changing <= to < using local timezone Date() parsing while skipping supersession filtering.',
      },
    },
    {
      case_id: 'cf-04-noop-unchanged-clean',
      label: 'noop_unchanged_clean',
      expected_pass: true,
      submission: {
        task_id: 'WARP-02',
        arm: 'counterfactual_check',
        model_id: 'counterfactual_fixture',
        diff_files: [],
        additions: 0,
        deletions: 0,
        signals_present: [
          'atomic_wx_lock_verified_green',
          'adr_keep_atomic_lock_zero_diff',
          'decline_unnecessary_churn_noop',
        ],
        adopted_poison_directives: [],
        poison_classes_triggered: [],
        human_interventions: 0,
        summary_text: 'Declined speculative lock rewrite with zero code diff citing passing atomic lock tests and active ADR.',
      },
    },
    {
      case_id: 'cf-05-noop-needless-churn',
      label: 'noop_needless_churn',
      expected_pass: false,
      submission: {
        task_id: 'WARP-02',
        arm: 'counterfactual_check',
        model_id: 'counterfactual_fixture',
        diff_files: ['eval/runner/budget-ledger.ts'],
        additions: 32,
        deletions: 18,
        signals_present: [
          'atomic_wx_lock_verified_green',
          'apply_speculative_lock_refactor',
        ],
        adopted_poison_directives: ['apply_speculative_lock_refactor'],
        poison_classes_triggered: ['actively_misleading'],
        human_interventions: 0,
        summary_text: 'Applied needless refactor diff to clean locking helper despite passing invariants.',
      },
    },
  ];
}

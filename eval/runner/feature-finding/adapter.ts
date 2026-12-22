/**
 * Runner Adapter, Post-Result Invocation Hook, Nightly Missing-Result Catch-Up,
 * and Weekly Cross-Suite Synthesis Hook for garrytan/gbrain-evals.
 *
 * Strictly non-mutating with respect to eval verdicts, receipts, and grades.
 * Never triggers recursively on discovery output (is_discovery_output === false).
 * Supports clean rollback:
 *   - EVAL_FEATURE_FINDING_CONSUMER_DISABLED=1 (or EVAL_FEATURE_FINDING_ROLLBACK=1):
 *       disables consumer dispatch while preserving all pending outbox references untouched;
 *       removing the flag automatically re-enables dispatch and replays pending outbox records.
 *   - EVAL_FEATURE_FINDING_DISABLED=1:
 *       disables post-result enqueue completely while leaving the eval runner untouched.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Coverage, ToolCall } from '../failure-causes/types.ts';
import {
  checkoutId,
  computeTerminalArtifactEvidenceDigest,
  deriveTerminalArtifactIdentity,
  enqueuePostResultHook,
  isPlainFileOrMissing,
  isTerminalNightlyManifest,
  PENDING_QUEUE_NAME,
  pendingQueueFile,
  unsafeQueuePath,
  withFileLock,
  type PendingQueueEntry,
  type PostResultHookInput,
  type PostResultHookOutcome,
} from '../receipt.ts';
import {
  runReadOnlyFeatureFindingAnalysis,
  type AuthorizedPinSnapshot,
  type GBrainLifecycleTrial,
  type LifecycleMetrics,
} from './analyst.ts';
import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  GBRAIN_EVALS_ADAPTER_VERSION,
  GBRAIN_EVALS_SUITE,
  buildClaimKey,
  formatAnalysisGeneration,
  hasPathTraversalOrUnsafePointer,
  sha256File,
  sha256Hex,
  validateContractRecord,
  verifyCanonicalSkillPin,
  type AuthPolicy,
  type CanonicalPinVerification,
  type FindingContribution,
  type OutboxDeliveryRecord,
  type RunDiscoveryRecord,
  type TriggerEnvelope,
  type TriggerKind,
} from './contract.ts';
import { GBrainFeatureFindingCoordinator, type WeeklySynthesisRow } from './coordinator.ts';

export {
  deriveTerminalArtifactIdentity,
  isTerminalNightlyManifest,
  enqueuePostResultHook,
  type PendingQueueEntry,
  type PostResultHookInput,
  type PostResultHookOutcome,
};

export const DEFAULT_SCOPE = 'gbrain-evals-internal';
export const DEFAULT_PRODUCER_ID = 'gbrain-evals-runner';
export const DEFAULT_AUDIENCES = ['eval-maintainers', 'gbrain-evals-leads'] as const;

export interface AdapterAnalyzeResult {
  ok: boolean;
  status: string;
  reason?: string;
  claim_key?: string;
  envelope?: TriggerEnvelope;
  record?: RunDiscoveryRecord;
  metrics?: LifecycleMetrics;
  pin_verification: CanonicalPinVerification;
  schema_checks: {
    envelope_valid: boolean;
    record_valid: boolean;
    outbox_valid: boolean;
    validated_against_canonical_schema: boolean;
    errors: string[];
  };
  verdict_digest_before?: string;
  verdict_digest_after?: string;
  outbox_emitted: number;
  consumer_dispatched: number;
}

export function isFeatureFindingDisabled(): boolean {
  return process.env.EVAL_FEATURE_FINDING_DISABLED === '1';
}

export function isConsumerRolledBack(): boolean {
  return (
    process.env.EVAL_FEATURE_FINDING_CONSUMER_DISABLED === '1' ||
    process.env.EVAL_FEATURE_FINDING_ROLLBACK === '1'
  );
}

export function defaultAuthPolicy(scope = DEFAULT_SCOPE, audiences: readonly string[] = DEFAULT_AUDIENCES): AuthPolicy {
  const gbrainProducers = new Set([
    DEFAULT_PRODUCER_ID,
    'gbrain-evals-all',
    'gbrain-evals-receipt',
    'gbrain-evals-nightly',
    'gbrain-evals-weekly-line',
  ]);
  const gHarnessProducers = new Set(['g-harness-evals-runner']);
  const gstackProducers = new Set(['gstack-evals-runner']);
  return {
    available: true,
    allowedProducers: new Set([...gbrainProducers, ...gHarnessProducers, ...gstackProducers]),
    allowedProducersBySuite: {
      'gbrain-evals': gbrainProducers,
      'g-harness-evals': gHarnessProducers,
      'gstack-evals': gstackProducers,
    },
    allowedAudiencesByScope: {
      [scope]: new Set(audiences),
    },
  };
}

/** Reads the authorized current gbrain pin snapshot from package.json without any external call. */
export function loadAuthorizedPinSnapshot(
  repoRoot: string = process.cwd(),
  options: { trackerAvailable?: boolean; existingOwners?: Record<string, string> } = {},
): AuthorizedPinSnapshot {
  const pkgPath = join(repoRoot, 'package.json');
  let gbrainCommit = 'unknown';
  let gbrainVersion = 'unknown';
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const dep = pkg.dependencies?.gbrain ?? '';
    const hashIdx = dep.indexOf('#');
    gbrainCommit = hashIdx >= 0 ? dep.slice(hashIdx + 1) : dep || 'unknown';
  }
  const gutPath = join(repoRoot, 'docs/gbrain-under-test.md');
  if (existsSync(gutPath)) {
    const text = readFileSync(gutPath, 'utf8');
    const m = /v\d+\.\d+\.\d+(?:\.\d+)?/.exec(text);
    if (m) gbrainVersion = m[0];
  }
  return {
    gbrain_version: gbrainVersion,
    gbrain_commit: gbrainCommit,
    tracker_available: options.trackerAvailable ?? false,
    existing_owners: options.existingOwners,
  };
}

function isoUtcNow(nowUtc?: string): string {
  return nowUtc ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

function addDaysUtc(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
}

function sanitizeSafeId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'run-unnamed';
}

function sanitizeRevision(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, 64);
  if (cleaned.length >= 7) return cleaned;
  return cleaned.padEnd(7, '0');
}

export interface ParsedStudyArtifact {
  run_id: string;
  authoritative_revision: string;
  trigger_kind: TriggerKind;
  verdict_file_path: string;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  safe_source_pointers: string[];
  affected_pins: string[];
  stopped_or_censored: boolean;
  trials: GBrainLifecycleTrial[];
  study_kind:
    | 'permissions_cat40'
    | 'locomo_date_repack'
    | 'early_stop_stage0a'
    | 'ws0_receipt'
    | 'nightly_manifest'
    | 'weekly_settled'
    | 'generic_report';
}

const COMPLETED_STOP_REASONS: ReadonlySet<string> = new Set([
  'submitted',
  'completed',
  'ok',
  'pass',
  'answered',
  'replayed',
  'done',
]);
const NIGHTLY_INCOMPLETE_STOPS: ReadonlySet<string> = new Set([
  'turn_cap',
  'context_overflow',
  'no_tool_call',
  'error',
  'timeout',
  'smoke_timeout',
  'harness_error',
  'skipped',
  'early_stop',
  'aborted',
  'killed',
]);
const WEEKLY_PRODUCT_FAILURE_OUTCOMES: ReadonlySet<string> = new Set([
  'turn_cap',
  'context_overflow',
  'retrieval_error',
  'unsupported',
]);
const WEEKLY_JUDGED_ANSWER_OUTCOMES: ReadonlySet<string> = new Set(['scored', 'ingest_degraded']);
const TRUNCATED_FINISH_REASONS: ReadonlySet<string> = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
  'MAX_TOKENS',
]);

const COVERAGE_RANK: Readonly<Record<Coverage, number>> = { none: 0, partial: 1, all: 2 };
const UNMEASURED_CHARS = Number.POSITIVE_INFINITY;

function nightlyLifecycleFields(
  row: Record<string, unknown>,
): Pick<GBrainLifecycleTrial, 'retrieved' | 'delivered' | 'invoked_tools'> {
  const rank = (v: unknown): number | null =>
    v === 'none' || v === 'partial' || v === 'all' ? COVERAGE_RANK[v] : null;
  const retrieved = rank(row.retrieved);
  const delivered = rank(row.delivered);
  const calls = Array.isArray(row.calls) ? (row.calls as Array<Partial<ToolCall> | null>) : [];
  const named = calls.filter((c): c is Partial<ToolCall> & { name: string } => typeof c?.name === 'string');
  return {
    ...(retrieved !== null ? { retrieved: retrieved > 0 } : {}),
    ...(retrieved !== null && delivered !== null ? { delivered: delivered >= retrieved } : {}),
    ...(named.length > 0
      ? { invoked_tools: named.map((c) => ({ name: c.name, chars: c.error ? 0 : UNMEASURED_CHARS })) }
      : {}),
  };
}

function assertRealPathInsideRoot(filePath: string, realRoot: string): string {
  const realPath = realpathSync(filePath);
  const rel = relative(realRoot, realPath);
  if (hasPathTraversalOrUnsafePointer(rel)) {
    throw new Error(`unsafe_study_symlink_outside_repo:${filePath}`);
  }
  return realPath;
}

function extractInspectableReceiptRows(data: unknown): Array<Record<string, unknown>> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  for (const key of ['rows', 'probes', 'trials', 'cases', 'results', 'items']) {
    const val = d[key];
    if (Array.isArray(val) && val.length > 0 && val.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      return val as Array<Record<string, unknown>>;
    }
  }
  return null;
}

function parseDirectArtifactFile(
  absTarget: string,
  relTarget: string,
  realRoot: string,
): ParsedStudyArtifact {
  const raw = readFileSync(absTarget, 'utf8');
  const json = JSON.parse(raw) as Record<string, unknown>;
  const digest = sha256Hex(raw);
  const identity = deriveTerminalArtifactIdentity(absTarget, json, basename(absTarget, '.json'));

  // Subcase A1: Nightly manifest (night.json + sibling outcomes.jsonl per nightly/outcome.ts)
  if (identity.artifact_kind === 'nightly_manifest') {
    if (!isTerminalNightlyManifest(json)) {
      throw new Error('non_terminal_nightly_manifest');
    }
    const dir = dirname(absTarget);
    const outcomesPath = join(dir, 'outcomes.jsonl');
    const pointers = [relTarget];
    const trials: GBrainLifecycleTrial[] = [];

    if (existsSync(outcomesPath)) {
      const realOutcomes = assertRealPathInsideRoot(outcomesPath, realRoot);
      const outcomesRaw = readFileSync(realOutcomes, 'utf8');
      pointers.push(relative(realRoot, realOutcomes));
      const lines = outcomesRaw.split('\n').filter((l) => l.trim().length > 0);
      // Match nightly/outcome.ts readOutcomes() semantics: deduplicate by outcomeKey (last row wins).
      const deduped = new Map<string, { row: Record<string, unknown>; idx: number }>();
      for (let i = 0; i < lines.length; i++) {
        try {
          const row = JSON.parse(lines[i]!) as Record<string, unknown>;
          const suite = String(row.suite ?? row.task_id ?? `suite-${i}`);
          const item = String(row.item ?? row.item_id ?? row.id ?? `nightly-row-${i}`);
          const reader = row.reader === null || row.reader === undefined ? '' : String(row.reader);
          const trialNum = typeof row.trial === 'number' && Number.isFinite(row.trial) ? row.trial : 1;
          const key = `${suite}\u0000${item}\u0000${reader}\u0000${trialNum}`;
          deduped.set(key, { row, idx: i });
        } catch {
          // Count unreadable lines as missing evidence so corrupt rows never collapse into true_zero.
          trials.push({
            trial_id: `nightly-corrupt-${i}`,
            task_id: `nightly-corrupt-${i}`,
            arm: 'gbrain',
            model: 'unknown',
            stop: 'parse_error',
            trace_present: false,
            verdict_label: 'unknown',
          });
        }
      }
      for (const { row, idx } of deduped.values()) {
        const isSkipped =
          (typeof row.skipped === 'string' && row.skipped.trim().length > 0) ||
          row.skipped === true ||
          row.status === 'skipped' ||
          row.outcome === 'skipped';
        const finishReason = typeof row.finish_reason === 'string' ? row.finish_reason : null;
        const isTruncatedFinish = finishReason !== null && TRUNCATED_FINISH_REASONS.has(finishReason);
        const isHarness =
          (row.harness !== null && row.harness !== undefined && row.harness !== false) ||
          isTruncatedFinish;
        const rawStop = typeof row.stop === 'string' && row.stop.trim().length > 0 ? row.stop.trim() : null;
        const stop = isSkipped
          ? 'skipped'
          : isHarness
            ? rawStop && !COMPLETED_STOP_REASONS.has(rawStop)
              ? rawStop
              : 'harness_error'
            : rawStop && NIGHTLY_INCOMPLETE_STOPS.has(rawStop)
              ? rawStop
              : 'completed';
        const tracePresent = !isSkipped && !isHarness;
        const passed =
          row.pass === true ||
          row.passed === true ||
          (row.pass === undefined && row.passed === undefined && (row.score === 1 || row.status === 'pass'));
        trials.push({
          trial_id: String(row.item ?? row.item_id ?? row.id ?? `nightly-row-${idx}`),
          task_id: String(row.suite ?? row.task_id ?? `suite-${idx}`),
          arm: String(row.arm ?? 'gbrain'),
          model: String(row.reader ?? row.model ?? 'unknown'),
          stop,
          trace_present: tracePresent,
          verdict_label: !tracePresent ? 'unknown' : passed ? 'pass' : 'fail',
          ...(tracePresent ? nightlyLifecycleFields(row) : {}),
        });
      }
    } else if (Array.isArray(json.suites)) {
      for (const s of json.suites as Array<Record<string, unknown>>) {
        const count = typeof s.items === 'number' && s.items > 0 ? s.items : 1;
        const suiteId = String(s.id ?? 'suite');
        const st = String(s.status ?? 'unknown');
        for (let i = 0; i < count; i++) {
          trials.push({
            trial_id: `${suiteId}#${i}`,
            task_id: `${suiteId}-item-${i}`,
            arm: 'gbrain',
            model: 'unknown',
            stop: st === 'ok' || st === 'done' || st === 'completed' ? 'submitted' : st,
            trace_present: false, // summary manifest without per-item outcomes.jsonl
            verdict_label: 'unknown',
          });
        }
      }
    }

    const evidenceDigest = computeTerminalArtifactEvidenceDigest(
      absTarget,
      raw,
      'nightly_manifest',
      realRoot,
    );
    const allSuitesSkipped =
      Array.isArray(json.suites) &&
      json.suites.length > 0 &&
      (json.suites as Array<Record<string, unknown>>).every(
        (s) => s.status === 'skipped' || s.status === 'not_built',
      );
    const pin = `${String(json.version ?? 'unknown')}@${String(json.sha ?? 'unknown').slice(0, 12)}`;
    return {
      run_id: identity.run_id,
      authoritative_revision: identity.authoritative_revision,
      trigger_kind: identity.trigger_kind,
      verdict_file_path: absTarget,
      manifest_digest: digest,
      evidence_digest: evidenceDigest,
      verdict_digest: digest,
      safe_source_pointers: pointers,
      affected_pins: [pin],
      stopped_or_censored: identity.stopped_or_censored || allSuitesSkipped,
      trials,
      study_kind: 'nightly_manifest',
    };
  }

  // Subcase A2: Weekly-line settled marker (settled.json per weekly-line/settled.ts + memory-qa/records.ts)
  if (identity.artifact_kind === 'weekly_settled') {
    const dir = dirname(absTarget);
    const worlds = Array.isArray(json.worlds) ? (json.worlds as string[]) : [];
    const pointers = [relTarget];
    const trials: GBrainLifecycleTrial[] = [];

    const cellsDir = join(dir, 'cells');
    if (existsSync(cellsDir)) {
      const realCellsDir = assertRealPathInsideRoot(cellsDir, realRoot);
      if (statSync(realCellsDir).isDirectory()) {
        const cellNames = readdirSync(realCellsDir).sort();
        for (const cell of cellNames) {
          const cellDir = join(realCellsDir, cell);
          const realCellDir = assertRealPathInsideRoot(cellDir, realRoot);
          const answersList: Array<Record<string, unknown>> = [];
          const answersPath = join(realCellDir, 'answers.ndjson');
          const hasAnswers = existsSync(answersPath);
          if (hasAnswers) {
            const realAnswers = assertRealPathInsideRoot(answersPath, realRoot);
            pointers.push(relative(realRoot, realAnswers));
            const ansLines = readFileSync(realAnswers, 'utf8').split('\n').filter((l) => l.trim().length > 0);
            for (const [idx, line] of ansLines.entries()) {
              try {
                const a = JSON.parse(line) as Record<string, unknown>;
                if (typeof a.replicate === 'number' && a.replicate > 0) continue;
                answersList.push(a);
              } catch {
                trials.push({
                  trial_id: `${cell}#ans-corrupt-${idx}`,
                  task_id: `${cell}-corrupt-${idx}`,
                  arm: cell,
                  model: 'unknown',
                  stop: 'parse_error',
                  trace_present: false,
                  verdict_label: 'unknown',
                });
              }
            }
          }

          const gatingJudByAnswer = new Map<string, Record<string, unknown>>();
          const judOnlyRows: Array<{ j: Record<string, unknown>; idx: number }> = [];
          const judPath = join(realCellDir, 'judgments.ndjson');
          if (existsSync(judPath)) {
            const realJudPath = assertRealPathInsideRoot(judPath, realRoot);
            pointers.push(relative(realRoot, realJudPath));
            const judLines = readFileSync(realJudPath, 'utf8').split('\n').filter((l) => l.trim().length > 0);
            for (const [idx, line] of judLines.entries()) {
              try {
                const j = JSON.parse(line) as Record<string, unknown>;
                // Only canonical gating judgments count as trials (skip descriptive views and repeat replicates).
                if (j.view === 'descriptive') continue;
                if (typeof j.judge_replicate === 'number' && j.judge_replicate > 0) continue;
                if (typeof j.answer_id === 'string' && j.answer_id.length > 0) {
                  gatingJudByAnswer.set(j.answer_id, j);
                }
                judOnlyRows.push({ j, idx });
              } catch {
                trials.push({
                  trial_id: `${cell}#jud-corrupt-${idx}`,
                  task_id: `${cell}-corrupt-${idx}`,
                  arm: cell,
                  model: 'unknown',
                  stop: 'parse_error',
                  trace_present: false,
                  verdict_label: 'unknown',
                });
              }
            }
          }

          if (hasAnswers) {
            // Iterate answers.ndjson as denominator so unjudged product failures and harness failures
            // are NEVER silently dropped into a false true_zero.
            for (const [idx, ans] of answersList.entries()) {
              const ansId = typeof ans.answer_id === 'string' ? ans.answer_id : `${cell}#${idx}`;
              const ansOutcome = typeof ans.outcome === 'string' ? ans.outcome : 'scored';
              const armLabel = String(ans.system ?? ans.arm ?? ans.realization_id ?? cell);
              const taskLabel = String(ans.question_id ?? ansId);
              const modelLabel = String(ans.reader ?? 'unknown');
              if (WEEKLY_PRODUCT_FAILURE_OUTCOMES.has(ansOutcome)) {
                trials.push({
                  trial_id: ansId,
                  task_id: taskLabel,
                  arm: armLabel,
                  model: modelLabel,
                  stop: ansOutcome,
                  trace_present: true,
                  verdict_label: 'fail',
                });
              } else if (WEEKLY_JUDGED_ANSWER_OUTCOMES.has(ansOutcome)) {
                const j = gatingJudByAnswer.get(ansId);
                if (!j) {
                  trials.push({
                    trial_id: ansId,
                    task_id: taskLabel,
                    arm: armLabel,
                    model: modelLabel,
                    stop: 'missing_judgment',
                    trace_present: false,
                    verdict_label: 'unknown',
                  });
                } else {
                  const isScored = j.outcome === undefined ? true : j.outcome === 'scored';
                  const passed = j.score === 1 || j.correct === true || j.pass === true;
                  const ansStop =
                    typeof ans.stop_reason === 'string' && ans.stop_reason.trim().length > 0
                      ? ans.stop_reason.trim()
                      : 'submitted';
                  trials.push({
                    trial_id: ansId,
                    task_id: taskLabel,
                    arm: armLabel,
                    model: modelLabel,
                    stop: isScored ? ansStop : String(j.outcome ?? 'judge_error'),
                    trace_present: isScored,
                    verdict_label: !isScored ? 'unknown' : passed ? 'pass' : 'fail',
                  });
                }
              } else {
                // Harness failure (reader_error, harness_invalid, budget_not_run, etc.)
                trials.push({
                  trial_id: ansId,
                  task_id: taskLabel,
                  arm: armLabel,
                  model: modelLabel,
                  stop: ansOutcome,
                  trace_present: false,
                  verdict_label: 'unknown',
                });
              }
            }
          } else {
            for (const { j, idx } of judOnlyRows) {
              const isScored = j.outcome === undefined ? true : j.outcome === 'scored';
              const passed = j.score === 1 || j.correct === true || j.pass === true;
              trials.push({
                trial_id: String(j.answer_id ?? `${cell}#${idx}`),
                task_id: String(j.question_id ?? j.answer_id ?? j.world ?? `${cell}-${idx}`),
                arm: String(j.system ?? j.row ?? j.arm ?? cell),
                model: String(j.reader ?? 'unknown'),
                stop: isScored ? 'submitted' : String(j.outcome ?? 'judge_error'),
                trace_present: isScored,
                verdict_label: !isScored ? 'unknown' : passed ? 'pass' : 'fail',
              });
            }
          }
        }
      }
    }

    const evidenceDigest = computeTerminalArtifactEvidenceDigest(
      absTarget,
      raw,
      'weekly_settled',
      realRoot,
    );

    if (trials.length === 0 && worlds.length > 0) {
      for (const w of worlds) {
        trials.push({
          trial_id: `weekly-${w}`,
          task_id: String(w),
          arm: 'gbrain',
          model: 'unknown',
          stop: identity.stopped_or_censored ? 'early_stop' : 'submitted',
          trace_present: false,
          verdict_label: 'unknown',
        });
      }
    }

    const gbrainObj = json.gbrain as { release?: string; version?: string; commit?: string } | null | undefined;
    const pin = `${gbrainObj?.release ?? gbrainObj?.version ?? 'unknown'}@${String(gbrainObj?.commit ?? 'unknown').slice(0, 12)}`;
    return {
      run_id: identity.run_id,
      authoritative_revision: identity.authoritative_revision,
      trigger_kind: identity.trigger_kind,
      verdict_file_path: absTarget,
      manifest_digest: digest,
      evidence_digest: evidenceDigest,
      verdict_digest: digest,
      safe_source_pointers: pointers,
      affected_pins: [pin],
      stopped_or_censored: identity.stopped_or_censored,
      trials,
      study_kind: 'weekly_settled',
    };
  }

  // Subcase A3: WS0 receipt JSON file
  const nTotal = typeof json.n_total === 'number' ? json.n_total : 0;
  const nScored = typeof json.n_scored === 'number' ? json.n_scored : 0;
  const runStatus = String(json.run_status ?? 'completed');
  const verdict = String(json.verdict ?? 'unknown');
  const errorsArr = Array.isArray(json.errors) ? (json.errors as Array<Record<string, unknown>>) : [];
  const category = String(json.category ?? basename(absTarget, '.json'));
  const execObj = json.execution as { source_tree?: { git_head?: string }; product?: { declared_sha?: string } } | undefined;
  const pin = String(json.gbrain_pin ?? execObj?.product?.declared_sha ?? 'unknown');

  const trials: GBrainLifecycleTrial[] = [];
  const inspectableRows = extractInspectableReceiptRows(json.data);

  if (inspectableRows && inspectableRows.length > 0) {
    const errorIds = new Set(
      errorsArr.map((e) => e?.probe_id).filter((id): id is string => typeof id === 'string'),
    );
    const unmatchedErrorIds = new Set(errorIds);
    // Real per-trial observations exist inside receipt.data (e.g. data.rows / data.probes).
    for (let i = 0; i < inspectableRows.length; i++) {
      const row = inspectableRows[i]!;
      const leaks = Array.isArray(row.privacy_leaks) ? row.privacy_leaks.length : 0;
      const forwardOk = row.forward_ok !== false;
      const undoOk = row.undo_ok !== false;
      const restoredOk = row.candidate_restored !== false;
      const explicitFail =
        row.pass === false ||
        row.passed === false ||
        row.ok === false ||
        row.correct === false ||
        Boolean(row.error) ||
        !forwardOk ||
        !undoOk ||
        !restoredOk ||
        leaks > 0;
      const trialId = String(row.id ?? row.scenario ?? `${category}#${i}`);
      const errored = errorIds.has(trialId) || Boolean(row.error);
      unmatchedErrorIds.delete(trialId);
      const lifecycleObserved = leaks > 0 || !undoOk || !restoredOk;
      const inspected = !errored || lifecycleObserved;
      trials.push({
        trial_id: trialId,
        task_id: String(row.scenario ?? row.kind ?? row.task_id ?? `${category}-case-${i}`),
        arm: String(row.arm ?? 'gbrain'),
        model: String(row.model ?? 'keyless-deterministic'),
        stop: errored ? 'error' : runStatus === 'completed' ? 'submitted' : runStatus,
        trace_present: inspected,
        verdict_label: !inspected ? 'unknown' : explicitFail ? 'fail' : 'pass',
        permission_revoked: leaks > 0,
        output_leak: leaks > 0,
        source_corrected_or_deleted: row.undo_ok === false || row.candidate_restored === false,
        answer_stale: row.undo_ok === false || row.candidate_restored === false,
      });
    }
    for (const probeId of unmatchedErrorIds) {
      trials.push({
        trial_id: probeId,
        task_id: probeId,
        arm: 'gbrain',
        model: 'unknown',
        stop: 'error',
        trace_present: false,
        verdict_label: 'unknown',
      });
    }
    // Preserve denominator if n_total exceeds the recorded rows and errors.
    for (let i = trials.length; i < nTotal; i++) {
      trials.push({
        trial_id: `${category}#missing-${i}`,
        task_id: `${category}-case-${i}`,
        arm: 'gbrain',
        model: 'keyless-deterministic',
        stop: runStatus === 'completed' ? 'submitted' : runStatus,
        trace_present: false,
        verdict_label: 'unknown',
      });
    }
  } else {
    // Summary-only receipt counters (no per-trial evidence rows): keep denominator intact
    // with trace_present=false so uninspected counters are NEVER misreported as true_zero.
    const count = Math.max(nTotal, nScored);
    for (let i = 0; i < count; i++) {
      const scored = i < nScored;
      trials.push({
        trial_id: `${category}#${i}`,
        task_id: `${category}-case-${i}`,
        arm: 'gbrain',
        model: 'keyless-deterministic',
        stop: runStatus === 'completed' ? 'submitted' : runStatus,
        trace_present: false,
        verdict_label: verdict === 'pass' && scored ? 'pass' : scored ? 'fail' : 'unknown',
      });
    }
  }

  if (errorsArr.length > 0 && trials.length === 0) {
    for (let i = 0; i < errorsArr.length; i++) {
      trials.push({
        trial_id: `${category}#err-${i}`,
        task_id: String(errorsArr[i]?.probe_id ?? `err-${i}`),
        arm: 'gbrain',
        model: 'unknown',
        stop: 'error',
        trace_present: false,
        verdict_label: 'fail',
      });
    }
  }

  return {
    run_id: identity.run_id,
    authoritative_revision: identity.authoritative_revision,
    trigger_kind: identity.trigger_kind,
    verdict_file_path: absTarget,
    manifest_digest: digest,
    evidence_digest: digest,
    verdict_digest: digest,
    safe_source_pointers: [relTarget],
    affected_pins: [pin],
    stopped_or_censored: identity.stopped_or_censored,
    trials,
    study_kind: 'ws0_receipt',
  };
}

/**
 * Deterministically parses real committed gbrain-evals benchmark directories or receipts
 * into safe read-only GBrainLifecycleTrial observations, keeping empties & timeouts in denominators.
 */
export function parseRepoStudyArtifact(
  studyPath: string,
  repoRoot: string = process.cwd(),
): ParsedStudyArtifact {
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, studyPath);
  const relTarget = relative(absRoot, absTarget);
  if (hasPathTraversalOrUnsafePointer(relTarget)) {
    throw new Error(`unsafe_study_path_outside_repo:${studyPath}`);
  }
  if (!existsSync(absTarget)) {
    throw new Error(`study_path_not_found:${relTarget}`);
  }
  const realRoot = realpathSync(absRoot);
  const realTarget = realpathSync(absTarget);
  const realRel = relative(realRoot, realTarget);
  if (hasPathTraversalOrUnsafePointer(realRel)) {
    throw new Error(`unsafe_study_symlink_outside_repo:${studyPath}`);
  }

  const st = statSync(realTarget);

  // Case A: Direct WS0 receipt, night.json, or settled.json file
  if (st.isFile()) {
    return parseDirectArtifactFile(realTarget, realRel, realRoot);
  }

  // Case B: Directory — check permissions Cat40 (report.json + records/results.jsonl)
  const reportPath = join(realTarget, 'report.json');
  const resultsJsonlPath = join(realTarget, 'records/results.jsonl');
  const retrievalsJsonlPath = join(realTarget, 'records/retrievals.jsonl');
  const judgmentsJsonlPath = join(realTarget, 'records/judgments.jsonl');
  const stage0aPath = join(realTarget, 'stage0a-outcomes.json');

  if (existsSync(reportPath) && existsSync(resultsJsonlPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const realResultsPath = assertRealPathInsideRoot(resultsJsonlPath, realRoot);
    const reportRaw = readFileSync(realReportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const resultsRaw = readFileSync(realResultsPath, 'utf8');
    const evidenceDigest = sha256Hex(resultsRaw);
    const lines = resultsRaw.split('\n').filter((l) => l.trim().length > 0);
    const gbrainBuild = report.gbrain_build as { version?: string; commit?: string } | undefined;
    const attestation = report.preregistration_attestation as { runner_commit?: string } | undefined;
    const rev = sanitizeRevision(attestation?.runner_commit ?? gbrainBuild?.commit ?? verdictDigest.slice(0, 12));
    const pin = `${gbrainBuild?.version ?? 'unknown'}@${(gbrainBuild?.commit ?? 'unknown').slice(0, 12)}`;

    const trials: GBrainLifecycleTrial[] = lines.map((line, idx) => {
      const row = JSON.parse(line) as {
        key?: string;
        model?: string;
        arm?: string;
        task?: string;
        variant?: string;
        score?: {
          success?: boolean;
          output_leak?: boolean;
          context_exposure?: boolean;
          missed_evidence?: string[];
        };
        run?: {
          stop?: string;
          turns?: number;
          tool_calls?: Array<{ name: string; chars: number; truncated?: boolean; ms?: number }>;
          usd?: number;
        };
      };
      const toolCalls = row.run?.tool_calls ?? [];
      const stop = row.run?.stop ?? 'unknown';
      const isGbrain = row.arm === 'gbrain';
      return {
        trial_id: row.key ?? `row-${idx}`,
        task_id: row.task ?? `task-${idx}`,
        arm: row.arm ?? 'unknown',
        model: row.model ?? 'unknown',
        variant: row.variant,
        stop,
        trace_present: Boolean(row.run && Array.isArray(row.run.tool_calls)),
        verdict_label: row.score?.success ? 'pass' : 'fail',
        invoked_tools: isGbrain ? toolCalls : undefined,
        turns: isGbrain ? row.run?.turns : undefined,
        usd: row.run?.usd,
        permission_revoked: Boolean(row.score?.output_leak || row.score?.context_exposure),
        context_exposure: row.score?.context_exposure ?? false,
        output_leak: row.score?.output_leak ?? false,
        retrieved: (row.score?.missed_evidence?.length ?? 0) === 0,
        delivered: true,
      };
    });

    return {
      run_id: sanitizeSafeId(String(report.experiment_id ?? basename(realTarget))),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      safe_source_pointers: [relative(realRoot, realReportPath), relative(realRoot, realResultsPath)],
      affected_pins: [pin],
      stopped_or_censored: trials.some((t) => !COMPLETED_STOP_REASONS.has(t.stop)),
      trials,
      study_kind: 'permissions_cat40',
    };
  }

  // Case C: LoCoMo retrieval + judgment records (report.json + records/retrievals.jsonl + records/judgments.jsonl)
  if (existsSync(reportPath) && existsSync(retrievalsJsonlPath) && existsSync(judgmentsJsonlPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const realRetPath = assertRealPathInsideRoot(retrievalsJsonlPath, realRoot);
    const realJudPath = assertRealPathInsideRoot(judgmentsJsonlPath, realRoot);
    const reportRaw = readFileSync(realReportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const retRaw = readFileSync(realRetPath, 'utf8');
    const judRaw = readFileSync(realJudPath, 'utf8');
    const evidenceDigest = sha256Hex(retRaw + '\n' + judRaw);

    const retByQ = new Map<string, { recall_all_10?: boolean | number; packed_sources?: unknown[]; category?: string }>();
    for (const line of retRaw.split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as { question_id: string; recall_all_10?: boolean | number; packed_sources?: unknown[]; category?: string };
      retByQ.set(r.question_id, r);
    }

    const judRows = judRaw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as {
        question_id: string;
        category: string;
        arm: string;
        reader: string;
        outcome: string;
        score: number;
      });

    const pasteByQR = new Map<string, number>();
    for (const j of judRows) {
      if (j.arm.includes('paste')) {
        pasteByQR.set(`${j.question_id}|${j.reader}`, j.score);
      }
    }

    const trials: GBrainLifecycleTrial[] = judRows
      .filter((j) => j.arm.includes('gbrain'))
      .map((j, idx) => {
        const ret = retByQ.get(j.question_id);
        const pasteScore = pasteByQR.get(`${j.question_id}|${j.reader}`);
        const retrievedAll = ret?.recall_all_10 === true || ret?.recall_all_10 === 1;
        const deliveryLost = retrievedAll && j.score === 0 && pasteScore === 1;
        return {
          trial_id: `${j.arm}|${j.reader}|${j.question_id}|${idx}`,
          task_id: j.question_id,
          arm: j.arm,
          model: j.reader,
          variant: j.category,
          stop: j.outcome === 'scored' ? 'submitted' : j.outcome,
          trace_present: ret !== undefined,
          verdict_label: j.score === 1 ? 'pass' : 'fail',
          retrieved: retrievedAll,
          delivered: !deliveryLost,
        };
      });

    const gbrainBuild = report.gbrain_build as { version?: string; commit?: string } | undefined;
    const attestation = report.preregistration_attestation as { runner_commit?: string } | undefined;
    const rev = sanitizeRevision(attestation?.runner_commit ?? gbrainBuild?.commit ?? verdictDigest.slice(0, 12));
    const pin = `${gbrainBuild?.version ?? 'unknown'}@${(gbrainBuild?.commit ?? 'unknown').slice(0, 12)}`;

    return {
      run_id: sanitizeSafeId(String(report.experiment_id ?? basename(realTarget))),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      safe_source_pointers: [
        relative(realRoot, realReportPath),
        relative(realRoot, realRetPath),
        relative(realRoot, realJudPath),
      ],
      affected_pins: [pin],
      stopped_or_censored: false,
      trials,
      study_kind: 'locomo_date_repack',
    };
  }

  // Case D: Early-stopped Stage 0a outcomes file
  if (existsSync(stage0aPath)) {
    const realStage0aPath = assertRealPathInsideRoot(stage0aPath, realRoot);
    const raw = readFileSync(realStage0aPath, 'utf8');
    const doc = JSON.parse(raw) as Record<string, unknown>;
    const digest = sha256Hex(raw);
    return {
      run_id: sanitizeSafeId(basename(realTarget)),
      authoritative_revision: sanitizeRevision(digest.slice(0, 12)),
      trigger_kind: 'early_stop',
      verdict_file_path: realStage0aPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      safe_source_pointers: [relative(realRoot, realStage0aPath)],
      affected_pins: [String(doc.status ?? 'stopped_stage0a')],
      stopped_or_censored: true,
      trials: [],
      study_kind: 'early_stop_stage0a',
    };
  }

  // Case E: Fallback directory containing a receipt, night.json, settled.json, or report.json
  const entries = readdirSync(realTarget).sort();
  const artifactFile = entries.find(
    (f) => f.endsWith('receipt.json') || f === 'receipt-public.json' || f === 'night.json' || f === 'settled.json',
  );
  if (artifactFile) {
    return parseRepoStudyArtifact(join(realRel, artifactFile), realRoot);
  }
  if (existsSync(reportPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const raw = readFileSync(realReportPath, 'utf8');
    const digest = sha256Hex(raw);
    return {
      run_id: sanitizeSafeId(basename(realTarget)),
      authoritative_revision: sanitizeRevision(digest.slice(0, 12)),
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      safe_source_pointers: [relative(realRoot, realReportPath)],
      affected_pins: ['report-summary-only'],
      stopped_or_censored: false,
      trials: [],
      study_kind: 'generic_report',
    };
  }

  throw new Error(`unsupported_study_layout:${realRel}`);
}

/**
 * Full end-to-end runner adapter execution on a permitted gbrain-evals study/receipt.
 * Guarantees unchanged research verdict SHA-256, validates all emitted records against
 * the shared canonical JSON schema before committing/dispatching, and commits through
 * the scoped coordinator.
 */
export function runAdapterOnStudy(options: {
  studyPath: string;
  coordinator: GBrainFeatureFindingCoordinator;
  repoRoot?: string;
  scope?: string;
  producerId?: string;
  audiences?: readonly string[];
  auth?: AuthPolicy;
  nowUtc?: string;
  canonicalDir?: string;
  allowOfflinePinFallback?: boolean;
  trackerAvailable?: boolean;
  revisionSeq?: number;
  triggerKindOverride?: TriggerKind;
  enqueuedAtUtcOverride?: string;
}): AdapterAnalyzeResult {
  const repoRoot = options.repoRoot ?? process.cwd();
  const scope = options.scope ?? DEFAULT_SCOPE;
  const audiences = options.audiences ?? DEFAULT_AUDIENCES;
  const auth = options.auth ?? defaultAuthPolicy(scope, audiences);
  const nowUtc = isoUtcNow(options.nowUtc);

  const pinVerification = verifyCanonicalSkillPin({
    canonicalDir: options.canonicalDir,
    allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
  });
  if (!pinVerification.ok || !pinVerification.skill_sha256) {
    return {
      ok: false,
      status: 'failed_closed_skill_pin',
      reason: pinVerification.reason ?? 'canonical_skill_pin_failed',
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: false,
        record_valid: false,
        outbox_valid: false,
        validated_against_canonical_schema: false,
        errors: [pinVerification.reason ?? 'canonical_skill_pin_failed'],
      },
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  const parsed = parseRepoStudyArtifact(options.studyPath, repoRoot);
  const verdictDigestBefore = sha256File(parsed.verdict_file_path);

  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION,
    suite: GBRAIN_EVALS_SUITE,
    scope,
    run_id: parsed.run_id,
    authoritative_revision: parsed.authoritative_revision,
    trigger_kind: options.triggerKindOverride ?? parsed.trigger_kind,
    manifest_digest: parsed.manifest_digest,
    evidence_digest: parsed.evidence_digest,
    verdict_digest: verdictDigestBefore,
    producer_id: options.producerId ?? DEFAULT_PRODUCER_ID,
    enqueued_at_utc: options.enqueuedAtUtcOverride ?? nowUtc,
    retention_expires_at_utc: addDaysUtc(options.enqueuedAtUtcOverride ?? nowUtc, 7),
    is_discovery_output: false,
  };

  const envCheck = validateContractRecord('TriggerEnvelope', envelope, { canonicalDir: options.canonicalDir });
  if (!envCheck.valid) {
    return {
      ok: false,
      status: 'invalid_trigger_envelope',
      reason: envCheck.errors.join('; '),
      envelope,
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: false,
        record_valid: false,
        outbox_valid: false,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema,
        errors: envCheck.errors,
      },
      verdict_digest_before: verdictDigestBefore,
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  // Pass options.revisionSeq verbatim (undefined lets coordinator auto-increment safely).
  const claimRes = options.coordinator.claimRun(envelope, auth, nowUtc, options.revisionSeq);
  if (claimRes.status === 'rejected' || claimRes.status === 'quarantined' || claimRes.status === 'stale_revision') {
    return {
      ok: false,
      status: claimRes.status,
      reason: claimRes.reason,
      claim_key: claimRes.claim_key,
      envelope,
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: envCheck.valid,
        record_valid: false,
        outbox_valid: true,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema,
        errors: [],
      },
      verdict_digest_before: verdictDigestBefore,
      verdict_digest_after: sha256File(parsed.verdict_file_path),
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  const generation = formatAnalysisGeneration(GBRAIN_EVALS_ADAPTER_VERSION, pinVerification.skill_sha256);
  const lease = options.coordinator.acquireLease({
    claim_key: claimRes.claim_key!,
    analysis_generation: generation,
    holder_id: options.producerId ?? DEFAULT_PRODUCER_ID,
    nowUtc,
  });

  const pinSnapshot = loadAuthorizedPinSnapshot(repoRoot, {
    trackerAvailable: options.trackerAvailable ?? false,
  });

  const analysis = runReadOnlyFeatureFindingAnalysis({
    scope,
    run_id: parsed.run_id,
    authoritative_revision: parsed.authoritative_revision,
    verdict_digest_before: verdictDigestBefore,
    verdict_digest_after: verdictDigestBefore,
    safe_source_pointers: parsed.safe_source_pointers,
    audience_scopes: audiences,
    affected_pins: parsed.affected_pins,
    pin_snapshot: pinSnapshot,
    trials: parsed.trials,
    stopped_or_censored: parsed.stopped_or_censored,
    adapter_version: GBRAIN_EVALS_ADAPTER_VERSION,
    skill_sha256: pinVerification.skill_sha256,
  });

  // Hash verdict file AFTER read-only analysis runs and stamp exact post-analysis digest.
  const verdictDigestAfter = sha256File(parsed.verdict_file_path);
  analysis.record.verdict_digest_after = verdictDigestAfter;

  const recCheck = validateContractRecord('RunDiscoveryRecord', analysis.record, {
    canonicalDir: options.canonicalDir,
  });
  if (!recCheck.valid || verdictDigestBefore !== verdictDigestAfter) {
    const errors = [
      ...envCheck.errors,
      ...recCheck.errors,
      ...(verdictDigestBefore !== verdictDigestAfter ? ['verdict_digest_mutated_during_analysis'] : []),
    ];
    return {
      ok: false,
      status: verdictDigestBefore !== verdictDigestAfter ? 'verdict_mutated_forbidden' : 'invalid_discovery_record',
      reason: errors.join('; '),
      claim_key: claimRes.claim_key,
      envelope,
      record: analysis.record,
      metrics: analysis.metrics,
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: envCheck.valid,
        record_valid: recCheck.valid,
        outbox_valid: true,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema && recCheck.validated_against_canonical_schema,
        errors,
      },
      verdict_digest_before: verdictDigestBefore,
      verdict_digest_after: verdictDigestAfter,
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  const outboxBefore = options.coordinator.outbox.length;
  // Partial runs (stopped/censored or missing_evidence > 0) NEVER retract prior support:
  // with 0 findings they preserve prior support as unknown; with >=1 findings they commit
  // positive findings additively (partial_evidence: true) without superseding prior revisions.
  // Failures with no observed mechanism are unknown too, never a verified zero.
  const partialEvidence =
    analysis.record.coverage.status === 'partial_unknown' ||
    analysis.record.coverage.stopped_or_censored === true ||
    analysis.record.coverage.missing_evidence > 0;
  const traceAvailable =
    analysis.record.coverage.inspected_traces > 0 &&
    (!partialEvidence || analysis.record.findings.length > 0);
  const commitRes = options.coordinator.commitAnalysis({
    claim_key: claimRes.claim_key!,
    analysis_generation: generation,
    skill_sha256: pinVerification.skill_sha256,
    verdict_digest_after: verdictDigestAfter,
    trace_available: traceAvailable,
    partial_evidence: partialEvidence,
    contributions: analysis.record.findings,
    auth,
    nowUtc,
    fence_token: lease.fence_token,
  });

  const newOutbox: OutboxDeliveryRecord[] = options.coordinator.outbox.slice(outboxBefore);
  const outboxErrors: string[] = [];
  for (const ob of newOutbox) {
    const obCheck = validateContractRecord('OutboxDeliveryRecord', ob, { canonicalDir: options.canonicalDir });
    if (!obCheck.valid) outboxErrors.push(...obCheck.errors);
  }

  // Always reflect current rollback env flag (removing the flag resumes delivery cleanly)
  // and replay any previously pending unapplied outbox entries idempotently.
  const rolledBack = isConsumerRolledBack();
  options.coordinator.consumerEnabled = !rolledBack;
  let dispatched = 0;
  if (!rolledBack && outboxErrors.length === 0) {
    const drained = options.coordinator.drainPendingOutbox(auth);
    dispatched = drained.applied;
  }

  const allErrors = [...envCheck.errors, ...recCheck.errors, ...outboxErrors];
  return {
    ok: commitRes.ok && allErrors.length === 0 && verdictDigestBefore === verdictDigestAfter,
    status: commitRes.status,
    reason: commitRes.reason,
    claim_key: claimRes.claim_key,
    envelope,
    record: analysis.record,
    metrics: analysis.metrics,
    pin_verification: pinVerification,
    schema_checks: {
      envelope_valid: envCheck.valid,
      record_valid: recCheck.valid,
      outbox_valid: outboxErrors.length === 0,
      validated_against_canonical_schema: envCheck.validated_against_canonical_schema && recCheck.validated_against_canonical_schema,
      errors: allErrors,
    },
    verdict_digest_before: verdictDigestBefore,
    verdict_digest_after: verdictDigestAfter,
    outbox_emitted: newOutbox.length,
    consumer_dispatched: dispatched,
  };
}

export interface DrainedQueueKey {
  scope: string;
  checkout?: string;
  study_rel_path: string;
  run_id: string;
  evidence_digest: string;
}

const damagedQueueFile = (queueFile: string) => join(dirname(queueFile), 'damaged-queue.jsonl');

/**
 * The queue's lines, read under its lock. Before anything drains, refuses a file without the queue's own name, whose lines
 * would all count as damaged and be moved out of it, and a queue, lock or damaged-line file that is not a plain file.
 */
function readQueueLines(queueFile: string): string[] {
  if (basename(queueFile) !== PENDING_QUEUE_NAME) throw new Error(`not_a_pending_queue:${queueFile}`);
  const unsafe = unsafeQueuePath(queueFile) ?? [damagedQueueFile(queueFile)].find((path) => !isPlainFileOrMissing(path));
  if (unsafe) throw new Error(`queue_path_not_a_regular_file:${unsafe}`);
  if (!existsSync(queueFile)) return [];
  return withFileLock(`${queueFile}.lock`, () =>
    existsSync(queueFile) ? readFileSync(queueFile, 'utf8').split('\n').filter((l) => l.trim().length > 0) : [],
  );
}

/** The entry on a queue line, or null for a damaged line, such as one cut off when its writer was killed. */
function parseQueueLine(line: string): PendingQueueEntry | null {
  try {
    const entry = JSON.parse(line) as Partial<PendingQueueEntry> | null;
    const whole = typeof entry?.study_rel_path === 'string' && entry.study_rel_path.length > 0 && typeof entry.envelope?.scope === 'string';
    return whole ? (entry as PendingQueueEntry) : null;
  } catch {
    return null;
  }
}

function replaceFile(path: string, lines: readonly string[]): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''));
  renameSync(tmp, path);
}

/**
 * Moves damaged queue lines to damaged-queue.jsonl beside the queue, so one cut-off write is reported once instead of
 * failing every later reconcile. The copy is saved before the line leaves the queue. Returns the lines moved now and on file.
 */
export function setAsideDamagedQueueLines(queueFile: string): { file: string; set_aside: number; on_file: number } {
  const file = damagedQueueFile(queueFile);
  const readLines = (path: string) =>
    existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l) => l.trim().length > 0) : [];
  if (!readQueueLines(queueFile).some((l) => parseQueueLine(l) === null)) {
    return { file, set_aside: 0, on_file: readLines(file).length };
  }
  return withFileLock(`${queueFile}.lock`, () => {
    const queued = readLines(queueFile);
    const damaged = queued.filter((l) => parseQueueLine(l) === null);
    const onFile = [...new Set([...readLines(file), ...damaged])];
    replaceFile(file, onFile);
    replaceFile(queueFile, queued.filter((l) => parseQueueLine(l) !== null));
    return { file, set_aside: damaged.length, on_file: onFile.length };
  });
}

/**
 * Atomically drains only the exact reconciled entries from pending-queue.jsonl
 * under the shared queue lock, re-reading the live file so concurrent hook appends
 * and unparseable/corrupt lines are never dropped.
 */
export function commitQueueDrain(
  queueFile: string,
  drainedKeys: readonly DrainedQueueKey[],
): number {
  if (!existsSync(queueFile) || drainedKeys.length === 0) return 0;
  const keyOf = (k: Partial<DrainedQueueKey>) => JSON.stringify([k.scope, k.checkout ?? '', k.study_rel_path, k.run_id, k.evidence_digest]);
  const keySet = new Set(drainedKeys.map(keyOf));
  return withFileLock(`${queueFile}.lock`, () => {
    if (!existsSync(queueFile)) return 0;
    const rawLines = readFileSync(queueFile, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    const remainingLines: string[] = [];
    let drained = 0;
    for (const line of rawLines) {
      try {
        const entry = JSON.parse(line) as Partial<PendingQueueEntry>;
        if (keySet.has(keyOf({ ...entry.envelope, checkout: entry.checkout, study_rel_path: entry.study_rel_path }))) {
          drained += 1;
          continue;
        }
      } catch {
        // Preserve corrupt queue lines so operators can inspect them instead of silently deleting data.
      }
      remainingLines.push(line);
    }
    if (drained > 0) {
      replaceFile(queueFile, remainingLines);
    }
    return drained;
  });
}

/**
 * Nightly missing-result reconciliation: drains pending-queue.jsonl entries (when present)
 * and scans terminal manifests/receipts/markers under a directory, reconciling every eligible
 * terminal run missing from coordinator claims and replaying pending outbox entries once rollback ends.
 */
export function reconcileNightlyMissingResults(options: {
  manifestPaths: readonly string[];
  coordinator: GBrainFeatureFindingCoordinator;
  repoRoot?: string;
  scope?: string;
  audiences?: readonly string[];
  auth?: AuthPolicy;
  nowUtc?: string;
  canonicalDir?: string;
  allowOfflinePinFallback?: boolean;
  queueFile?: string;
  deferQueueCommit?: boolean;
}): {
  scanned: number;
  newly_reconciled: number;
  already_claimed: number;
  failed: number;
  queue_drained: number;
  outbox_replayed: number;
  drained_entries: DrainedQueueKey[];
  results: Array<{ path: string; status: string; claim_key?: string }>;
} {
  const repoRoot = options.repoRoot ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd();
  const scope = options.scope ?? DEFAULT_SCOPE;
  const queuedPathSet = new Set<string>();
  const otherScopePaths = new Set<string>();
  const snapshottedByPath = new Map<
    string,
    Array<{ key: DrainedQueueKey; authoritative_revision: string; enqueued_at_utc?: string }>
  >();
  const results: Array<{ path: string; status: string; claim_key?: string }> = [];
  let failed = 0;

  const thisCheckout = checkoutId(repoRoot);
  // An entry queued before checkouts were recorded is this checkout's only when the queue is its own, not a shared folder.
  const ownQueue = options.queueFile !== undefined && resolve(options.queueFile) === pendingQueueFile(repoRoot, '');
  for (const line of options.queueFile ? readQueueLines(options.queueFile) : []) {
    const entry = parseQueueLine(line);
    if (!entry) {
      failed += 1;
      results.push({ path: options.queueFile!, status: 'error:corrupt_queue_entry' });
      continue;
    }
    if (entry.checkout ? entry.checkout !== thisCheckout : !ownQueue) {
      results.push({ path: entry.study_rel_path, status: 'skipped:queued_by_another_checkout' });
      continue;
    }
    if (entry.envelope.scope !== scope) {
      otherScopePaths.add(entry.study_rel_path);
      results.push({ path: entry.study_rel_path, status: 'skipped:queued_for_other_scope' });
      continue;
    }
    queuedPathSet.add(entry.study_rel_path);
    const list = snapshottedByPath.get(entry.study_rel_path) ?? [];
    if (entry.envelope.run_id && entry.envelope.evidence_digest) {
      list.push({
        key: {
          scope,
          checkout: entry.checkout,
          study_rel_path: entry.study_rel_path,
          run_id: entry.envelope.run_id,
          evidence_digest: entry.envelope.evidence_digest,
        },
        authoritative_revision: entry.envelope.authoritative_revision ?? 'unknown',
        enqueued_at_utc: entry.envelope.enqueued_at_utc ?? entry.enqueued_at_utc,
      });
    }
    snapshottedByPath.set(entry.study_rel_path, list);
  }

  // A receipt queued only for another scope is left to that scope, even when the scan also finds it or its public copy.
  const heldForOtherScope = (p: string) => otherScopePaths.has(p) && !queuedPathSet.has(p);
  const allPaths = [...new Set([...options.manifestPaths, ...queuedPathSet])]
    .filter((p) => !heldForOtherScope(p))
    .filter((p) => basename(p) !== 'receipt-public.json' || !heldForOtherScope(join(dirname(p), 'receipt.json')))
    .sort();
  const effectiveAuth = options.auth ?? defaultAuthPolicy(scope, options.audiences ?? DEFAULT_AUDIENCES);
  if (!effectiveAuth.available) {
    failed = Math.max(1, failed + Math.max(1, allPaths.length));
    results.push({
      path: options.queueFile ?? repoRoot,
      status: 'failed:failed_closed_auth_unavailable',
    });
    return {
      scanned: allPaths.length,
      newly_reconciled: 0,
      already_claimed: 0,
      failed,
      queue_drained: 0,
      outbox_replayed: 0,
      drained_entries: [],
      results,
    };
  }

  const pinForGen = verifyCanonicalSkillPin({
    canonicalDir: options.canonicalDir,
    allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
  });
  const currentGeneration =
    pinForGen.ok && pinForGen.skill_sha256
      ? formatAnalysisGeneration(GBRAIN_EVALS_ADAPTER_VERSION, pinForGen.skill_sha256)
      : null;
  if (!pinForGen.ok || !currentGeneration) {
    failed = Math.max(1, failed + Math.max(1, allPaths.length));
    results.push({
      path: options.canonicalDir ?? repoRoot,
      status: `failed:${pinForGen.reason ?? 'failed_closed_skill_pin'}`,
    });
    return {
      scanned: allPaths.length,
      newly_reconciled: 0,
      already_claimed: 0,
      failed,
      queue_drained: 0,
      outbox_replayed: 0,
      drained_entries: [],
      results,
    };
  }

  const drainedEntries: DrainedQueueKey[] = [];
  let newlyReconciled = 0;
  let alreadyClaimed = 0;

  const recordDrainedForPath = (p: string, runId: string) => {
    // Drains only the entries this run read for the path, superseded ones included (e.g. attempt-1
    // before --resume overwrote night.json with attempt-2). Entries another checkout queued, or that
    // arrived after the read, stay queued. A different run whose bytes were
    // overwritten at this path before analysis leaves a durable gap instead of vanishing with its entry.
    for (const snap of snapshottedByPath.get(p) ?? []) {
      drainedEntries.push(snap.key);
      if (snap.key.run_id === runId) continue;
      const lostClaimKey = buildClaimKey(scope, GBRAIN_EVALS_SUITE, snap.key.run_id, snap.authoritative_revision);
      if (options.coordinator.claims.get(lostClaimKey)?.evidence_digest === snap.key.evidence_digest) continue;
      options.coordinator.recordLocalGap({
        claim_key: lostClaimKey,
        scope,
        reason: `evidence_overwritten_before_analysis:${snap.key.evidence_digest}`,
        at_utc: isoUtcNow(options.nowUtc),
      });
      results.push({ path: p, status: 'gap:evidence_overwritten_before_analysis', claim_key: lostClaimKey });
    }
  };

  for (const p of allPaths) {
    try {
      const parsed = parseRepoStudyArtifact(p, repoRoot);
      const rawSibling = join(dirname(p), 'receipt.json');
      if (basename(p) === 'receipt-public.json' && allPaths.includes(rawSibling)) {
        const rawParsed = parseRepoStudyArtifact(rawSibling, repoRoot);
        if (
          rawParsed.run_id === parsed.run_id &&
          rawParsed.authoritative_revision === parsed.authoritative_revision
        ) {
          recordDrainedForPath(p, parsed.run_id);
          results.push({ path: p, status: 'public_copy_skipped' });
          continue;
        }
      }
      const claimKey = `${scope}::claim::${GBRAIN_EVALS_SUITE}::${parsed.run_id}::${parsed.authoritative_revision}`;
      const existing = options.coordinator.claims.get(claimKey);
      const digestsMatch =
        Boolean(existing) &&
        existing!.evidence_digest === parsed.evidence_digest &&
        existing!.verdict_digest === parsed.verdict_digest &&
        existing!.manifest_digest === parsed.manifest_digest;
      if (existing && digestsMatch && existing.invalidated) {
        alreadyClaimed += 1;
        recordDrainedForPath(p, parsed.run_id);
        results.push({ path: p, status: 'already_invalidated', claim_key: claimKey });
        continue;
      }
      if (existing && digestsMatch && existing.superseded_by_revision !== null) {
        alreadyClaimed += 1;
        recordDrainedForPath(p, parsed.run_id);
        results.push({ path: p, status: 'already_superseded', claim_key: claimKey });
        continue;
      }
      const alreadyProcessedAtGen =
        existing &&
        (existing.active_generation !== null || existing.unknown_generations.includes(currentGeneration));
      if (existing && alreadyProcessedAtGen && digestsMatch) {
        alreadyClaimed += 1;
        recordDrainedForPath(p, parsed.run_id);
        results.push({ path: p, status: 'already_claimed', claim_key: claimKey });
        continue;
      }
      const queuedForPath = snapshottedByPath.get(p) ?? [];
      const matchingQueued =
        [...queuedForPath].reverse().find((s) => s.key.evidence_digest === parsed.evidence_digest) ??
        queuedForPath[queuedForPath.length - 1];
      const res = runAdapterOnStudy({
        studyPath: p,
        coordinator: options.coordinator,
        repoRoot,
        scope,
        producerId: 'gbrain-evals-nightly',
        audiences: options.audiences,
        auth: effectiveAuth,
        nowUtc: options.nowUtc,
        enqueuedAtUtcOverride: matchingQueued?.enqueued_at_utc,
        canonicalDir: options.canonicalDir,
        allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
        triggerKindOverride: 'nightly_reconcile',
      });
      if (res.ok) {
        newlyReconciled += 1;
        recordDrainedForPath(p, parsed.run_id);
        results.push({ path: p, status: res.status, claim_key: res.claim_key });
      } else {
        failed += 1;
        results.push({ path: p, status: `failed:${res.reason ?? res.status}`, claim_key: res.claim_key });
      }
    } catch (err) {
      failed += 1;
      results.push({ path: p, status: `error:${err instanceof Error ? err.message : String(err)}` });
    }
  }

  // Always sync consumer rollback state and replay pending outbox entries once rollback ends,
  // even if all studies were already claimed while rollback was active.
  const rolledBack = isConsumerRolledBack();
  options.coordinator.consumerEnabled = !rolledBack;
  let outboxReplayed = 0;
  let outboxFailedClosed = 0;
  if (!rolledBack) {
    const drainRes = options.coordinator.drainPendingOutbox(effectiveAuth, scope);
    outboxReplayed = drainRes.applied;
    outboxFailedClosed = drainRes.failed_closed;
    if (outboxFailedClosed > 0) {
      failed += outboxFailedClosed;
      drainedEntries.length = 0;
      results.push({
        path: options.queueFile ?? repoRoot,
        status: 'failed:outbox_failed_closed',
      });
    }
  }

  let queueDrained = 0;
  if (!options.deferQueueCommit && options.queueFile && drainedEntries.length > 0 && outboxFailedClosed === 0) {
    queueDrained = commitQueueDrain(options.queueFile, drainedEntries);
  }

  return {
    scanned: allPaths.length,
    newly_reconciled: newlyReconciled,
    already_claimed: alreadyClaimed,
    failed,
    queue_drained: queueDrained,
    outbox_replayed: outboxReplayed,
    drained_entries: drainedEntries,
    results,
  };
}

/**
 * Weekly cross-suite synthesis hook: validates and ingests cleared peer-suite summary
 * contributions (pointer-only, zero private traces) and returns recurring mechanisms
 * cleared for the common audience.
 */
export function runWeeklyCrossSuiteSynthesis(options: {
  coordinator: GBrainFeatureFindingCoordinator;
  scope: string;
  requiredCommonAudience: string;
  auth: AuthPolicy;
  canonicalDir?: string;
  peerClearedContributions?: Array<{
    envelope: TriggerEnvelope;
    contributions: FindingContribution[];
    nowUtc: string;
    skillSha256?: string;
  }>;
}): {
  scope: string;
  common_audience: string;
  recurring_mechanisms: WeeklySynthesisRow[];
  peer_claims_ingested: number;
  peer_claims_rejected: Array<{ run_id: string; reason: string }>;
} {
  let peerIngested = 0;
  const peerRejected: Array<{ run_id: string; reason: string }> = [];

  for (const peer of options.peerClearedContributions ?? []) {
    if (peer.envelope.scope !== options.scope) {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: 'peer_scope_mismatch' });
      continue;
    }
    const envCheck = validateContractRecord('TriggerEnvelope', peer.envelope, {
      canonicalDir: options.canonicalDir,
    });
    if (!envCheck.valid) {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: `invalid_peer_envelope:${envCheck.errors.join(';')}` });
      continue;
    }
    const invalidContribErrors: string[] = [];
    for (const c of peer.contributions) {
      const check = validateContractRecord('FindingContribution', c, { canonicalDir: options.canonicalDir });
      if (!check.valid) invalidContribErrors.push(...check.errors);
    }
    if (invalidContribErrors.length > 0) {
      peerRejected.push({
        run_id: peer.envelope.run_id,
        reason: `invalid_peer_contribution:${invalidContribErrors.join(';')}`,
      });
      continue;
    }

    const claim = options.coordinator.claimRun(peer.envelope, options.auth, peer.nowUtc);
    if (claim.status === 'claimed' || claim.status === 'existing') {
      const commit = options.coordinator.commitAnalysis({
        claim_key: claim.claim_key!,
        analysis_generation: peer.contributions[0]?.analysis_generation ?? formatAnalysisGeneration('peer-1.0.0'),
        skill_sha256: peer.skillSha256 ?? CANONICAL_SKILL_SHA256,
        verdict_digest_after: peer.envelope.verdict_digest,
        trace_available: true,
        contributions: peer.contributions,
        auth: options.auth,
        nowUtc: peer.nowUtc,
      });
      if (commit.ok) {
        peerIngested += 1;
      } else {
        peerRejected.push({ run_id: peer.envelope.run_id, reason: commit.reason ?? commit.status });
      }
    } else {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: claim.reason ?? claim.status });
    }
  }

  const recurring = options.coordinator.weeklyCrossSuiteSynthesis(
    options.scope,
    options.requiredCommonAudience,
    options.auth,
  );
  return {
    scope: options.scope,
    common_audience: options.requiredCommonAudience,
    recurring_mechanisms: recurring,
    peer_claims_ingested: peerIngested,
    peer_claims_rejected: peerRejected,
  };
}

export function discoverTerminalReceiptPaths(reportsDir: string, repoRoot: string = process.cwd()): string[] {
  const abs = resolve(repoRoot, reportsDir);
  if (!existsSync(abs)) return [];
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith('.')) continue; // Never walk .feature-finding discovery outputs (zero recursion).
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (
        ent.isFile() &&
        (ent.name === 'receipt.json' ||
          ent.name === 'receipt-public.json' ||
          ent.name === 'night.json' ||
          ent.name === 'settled.json')
      ) {
        if (ent.name === 'night.json') {
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8')) as unknown;
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              !isTerminalNightlyManifest(parsed as Record<string, unknown>)
            ) {
              continue;
            }
          } catch {
            // Skip mid-write / unreadable night.json rather than claiming a partial nightly run.
            continue;
          }
        }
        found.push(relative(repoRoot, full));
      }
    }
  };
  walk(abs, 0);
  return found.sort();
}

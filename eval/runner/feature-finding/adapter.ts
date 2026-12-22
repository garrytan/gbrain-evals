/**
 * Runner Adapter, Post-Result Invocation Hook, Nightly Missing-Result Catch-Up,
 * and Weekly Cross-Suite Synthesis Hook for garrytan/gbrain-evals.
 *
 * Strictly non-mutating with respect to eval verdicts, receipts, and grades.
 * Never triggers recursively on discovery output (is_discovery_output === false).
 * Supports clean rollback:
 *   - EVAL_FEATURE_FINDING_CONSUMER_DISABLED=1 (or EVAL_FEATURE_FINDING_ROLLBACK=1):
 *       disables consumer dispatch while preserving all pending outbox references untouched.
 *   - EVAL_FEATURE_FINDING_DISABLED=1:
 *       disables post-result enqueue completely while leaving the eval runner untouched.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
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

export const DEFAULT_SCOPE = 'gbrain-evals-internal';
export const DEFAULT_PRODUCER_ID = 'gbrain-evals-runner';
export const DEFAULT_AUDIENCES = ['eval-maintainers', 'gbrain-evals-leads'] as const;

export interface PendingQueueEntry {
  envelope: TriggerEnvelope;
  study_rel_path: string;
  queued_by: string;
  enqueued_at_utc: string;
}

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

export interface PostResultHookInput {
  receiptPath: string;
  category: string;
  runStatus: string;
  verdict?: string;
  sourceHook: 'receipt' | 'all' | 'nightly' | 'weekly-line';
  isDiscoveryOutput?: boolean;
  repoRoot?: string;
  queueDir?: string;
  nowUtc?: string;
}

export interface PostResultHookOutcome {
  enqueued: boolean;
  reason: string;
  queue_file?: string;
  envelope?: TriggerEnvelope;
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
  return {
    available: true,
    allowedProducers: new Set([
      DEFAULT_PRODUCER_ID,
      'gbrain-evals-all',
      'gbrain-evals-receipt',
      'gbrain-evals-nightly',
      'gbrain-evals-weekly-line',
      'g-harness-evals-runner',
      'gstack-evals-runner',
    ]),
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
  return `${cleaned.padEnd(7, '0')}`;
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
  study_kind: 'permissions_cat40' | 'locomo_date_repack' | 'early_stop_stage0a' | 'ws0_receipt' | 'generic_report';
}

/**
 * Deterministically parses real committed gbrain-evals benchmark directories or receipts
 * into safe read-only GBrainLifecycleTrial observations, keeping empties & timeouts in denominators.
 */
export function parseRepoStudyArtifact(
  studyPath: string,
  repoRoot: string = process.cwd(),
): ParsedStudyArtifact {
  const absTarget = resolve(repoRoot, studyPath);
  const relTarget = relative(repoRoot, absTarget);
  if (hasPathTraversalOrUnsafePointer(relTarget)) {
    throw new Error(`unsafe_study_path_outside_repo:${studyPath}`);
  }
  if (!existsSync(absTarget)) {
    throw new Error(`study_path_not_found:${relTarget}`);
  }

  const st = statSync(absTarget);

  // Case A: Direct WS0 receipt JSON file
  if (st.isFile()) {
    const raw = readFileSync(absTarget, 'utf8');
    const json = JSON.parse(raw) as Record<string, unknown>;
    const digest = sha256Hex(raw);
    const nTotal = typeof json.n_total === 'number' ? json.n_total : 0;
    const nScored = typeof json.n_scored === 'number' ? json.n_scored : 0;
    const runStatus = String(json.run_status ?? 'completed');
    const verdict = String(json.verdict ?? 'unknown');
    const errorsArr = Array.isArray(json.errors) ? (json.errors as Array<Record<string, unknown>>) : [];
    const category = String(json.category ?? basename(absTarget, '.json'));
    const execObj = json.execution as { source_tree?: { git_head?: string }; product?: { declared_sha?: string } } | undefined;
    const rev = sanitizeRevision(execObj?.source_tree?.git_head ?? execObj?.product?.declared_sha ?? digest.slice(0, 12));
    const pin = String(json.gbrain_pin ?? execObj?.product?.declared_sha ?? 'unknown');

    const trials: GBrainLifecycleTrial[] = [];
    for (let i = 0; i < nTotal; i++) {
      const scored = i < nScored;
      trials.push({
        trial_id: `${category}#${i}`,
        task_id: `${category}-case-${i}`,
        arm: 'gbrain',
        model: 'keyless-deterministic',
        stop: runStatus === 'completed' ? 'submitted' : runStatus,
        trace_present: scored,
        verdict_label: verdict === 'pass' && scored ? 'pass' : scored ? 'fail' : 'unknown',
      });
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
      run_id: sanitizeSafeId(category),
      authoritative_revision: rev,
      trigger_kind: runStatus === 'completed' ? 'durable_completion' : 'early_stop',
      verdict_file_path: absTarget,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      safe_source_pointers: [relTarget],
      affected_pins: [pin],
      stopped_or_censored: runStatus !== 'completed',
      trials,
      study_kind: 'ws0_receipt',
    };
  }

  // Case B: Directory — check permissions Cat40 (report.json + records/results.jsonl)
  const reportPath = join(absTarget, 'report.json');
  const resultsJsonlPath = join(absTarget, 'records/results.jsonl');
  const retrievalsJsonlPath = join(absTarget, 'records/retrievals.jsonl');
  const judgmentsJsonlPath = join(absTarget, 'records/judgments.jsonl');
  const stage0aPath = join(absTarget, 'stage0a-outcomes.json');

  if (existsSync(reportPath) && existsSync(resultsJsonlPath)) {
    const reportRaw = readFileSync(reportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const resultsRaw = readFileSync(resultsJsonlPath, 'utf8');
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
        context_exposure: row.score?.context_exposure ?? false,
        output_leak: row.score?.output_leak ?? false,
        retrieved: (row.score?.missed_evidence?.length ?? 0) === 0,
        delivered: true,
      };
    });

    return {
      run_id: sanitizeSafeId(String(report.experiment_id ?? basename(absTarget))),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: reportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      safe_source_pointers: [relative(repoRoot, reportPath), relative(repoRoot, resultsJsonlPath)],
      affected_pins: [pin],
      stopped_or_censored: trials.some((t) => t.stop !== 'submitted' && t.stop !== 'completed'),
      trials,
      study_kind: 'permissions_cat40',
    };
  }

  // Case C: LoCoMo retrieval + judgment records (report.json + records/retrievals.jsonl + records/judgments.jsonl)
  if (existsSync(reportPath) && existsSync(retrievalsJsonlPath) && existsSync(judgmentsJsonlPath)) {
    const reportRaw = readFileSync(reportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const retRaw = readFileSync(retrievalsJsonlPath, 'utf8');
    const judRaw = readFileSync(judgmentsJsonlPath, 'utf8');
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
        // Retrieved all gold sessions yet gbrain failed while matched whole-conversation paste passed => delivery/packing loss.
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
      run_id: sanitizeSafeId(String(report.experiment_id ?? basename(absTarget))),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: reportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      safe_source_pointers: [
        relative(repoRoot, reportPath),
        relative(repoRoot, retrievalsJsonlPath),
        relative(repoRoot, judgmentsJsonlPath),
      ],
      affected_pins: [pin],
      stopped_or_censored: false,
      trials,
      study_kind: 'locomo_date_repack',
    };
  }

  // Case D: Early-stopped Stage 0a outcomes file
  if (existsSync(stage0aPath)) {
    const raw = readFileSync(stage0aPath, 'utf8');
    const doc = JSON.parse(raw) as Record<string, unknown>;
    const digest = sha256Hex(raw);
    return {
      run_id: sanitizeSafeId(basename(absTarget)),
      authoritative_revision: sanitizeRevision(digest.slice(0, 12)),
      trigger_kind: 'early_stop',
      verdict_file_path: stage0aPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      safe_source_pointers: [relative(repoRoot, stage0aPath)],
      affected_pins: [String(doc.status ?? 'stopped_stage0a')],
      stopped_or_censored: true,
      trials: [],
      study_kind: 'early_stop_stage0a',
    };
  }

  // Case E: Fallback directory containing a receipt or report.json
  const entries = readdirSync(absTarget);
  const receiptFile = entries.find((f) => f.endsWith('receipt.json') || f === 'receipt-public.json');
  if (receiptFile) {
    return parseRepoStudyArtifact(join(relTarget, receiptFile), repoRoot);
  }
  if (existsSync(reportPath)) {
    const raw = readFileSync(reportPath, 'utf8');
    const digest = sha256Hex(raw);
    return {
      run_id: sanitizeSafeId(basename(absTarget)),
      authoritative_revision: sanitizeRevision(digest.slice(0, 12)),
      trigger_kind: 'durable_completion',
      verdict_file_path: reportPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      safe_source_pointers: [relative(repoRoot, reportPath)],
      affected_pins: ['report-summary-only'],
      stopped_or_censored: false,
      trials: [],
      study_kind: 'generic_report',
    };
  }

  throw new Error(`unsupported_study_layout:${relTarget}`);
}

/**
 * Full end-to-end runner adapter execution on a permitted gbrain-evals study/receipt.
 * Guarantees unchanged research verdict SHA-256, validates all emitted records against
 * the shared canonical JSON schema, and commits through the scoped coordinator.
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
    enqueued_at_utc: nowUtc,
    retention_expires_at_utc: addDaysUtc(nowUtc, 7),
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

  const claimRes = options.coordinator.claimRun(envelope, auth, nowUtc, options.revisionSeq ?? 1);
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

  const verdictDigestAfter = sha256File(parsed.verdict_file_path);
  const analysis = runReadOnlyFeatureFindingAnalysis({
    scope,
    run_id: parsed.run_id,
    authoritative_revision: parsed.authoritative_revision,
    verdict_digest_before: verdictDigestBefore,
    verdict_digest_after: verdictDigestAfter,
    safe_source_pointers: parsed.safe_source_pointers,
    audience_scopes: audiences,
    affected_pins: parsed.affected_pins,
    pin_snapshot: pinSnapshot,
    trials: parsed.trials,
    stopped_or_censored: parsed.stopped_or_censored,
    adapter_version: GBRAIN_EVALS_ADAPTER_VERSION,
    skill_sha256: pinVerification.skill_sha256,
  });

  const recCheck = validateContractRecord('RunDiscoveryRecord', analysis.record, {
    canonicalDir: options.canonicalDir,
  });

  const outboxBefore = options.coordinator.outbox.length;
  const traceAvailable = analysis.record.coverage.inspected_traces > 0 || analysis.record.coverage.eligible_trials === 0;
  const commitRes = options.coordinator.commitAnalysis({
    claim_key: claimRes.claim_key!,
    analysis_generation: generation,
    skill_sha256: pinVerification.skill_sha256,
    verdict_digest_after: verdictDigestAfter,
    trace_available: traceAvailable,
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

  let dispatched = 0;
  if (!isConsumerRolledBack()) {
    for (const ob of newOutbox) {
      const applied = options.coordinator.applyOutboxRecord(ob, auth);
      if (applied === 'applied') dispatched += 1;
    }
  } else {
    options.coordinator.consumerEnabled = false;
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

/**
 * Default automatic post-result invocation hook called by terminal eval runner paths
 * (receipt.ts, all.ts, nightly/run.ts, weekly-line/runner.ts).
 *
 * Strictly outside the scoring path:
 * - Never modifies the receipt or verdict bytes.
 * - Never triggers recursively on discovery outputs.
 * - Fails silently to callers (never crashes or changes an eval exit code).
 * - Preserves pending references under rollback (EVAL_FEATURE_FINDING_CONSUMER_DISABLED=1).
 * - Only writes under eval/reports/.feature-finding/ (or explicit EVAL_FEATURE_FINDING_QUEUE_DIR)
 *   so isolated temp-dir unit tests never get unexpected sibling files.
 */
export function enqueuePostResultHook(input: PostResultHookInput): PostResultHookOutcome {
  if (input.isDiscoveryOutput === true) {
    return { enqueued: false, reason: 'recursive_discovery_output_forbidden' };
  }
  if (isFeatureFindingDisabled()) {
    return { enqueued: false, reason: 'disabled_by_env_flag' };
  }
  const repoRoot = resolve(input.repoRoot ?? process.cwd());
  const absReceipt = resolve(repoRoot, input.receiptPath);
  const relReceipt = relative(repoRoot, absReceipt);

  // Only auto-enqueue for receipts inside eval/reports/ or when an explicit queueDir is configured.
  const explicitQueueDir = input.queueDir ?? process.env.EVAL_FEATURE_FINDING_QUEUE_DIR;
  const inEvalReports = !relReceipt.startsWith('..') && relReceipt.startsWith('eval/reports/');
  if (!explicitQueueDir && !inEvalReports) {
    return { enqueued: false, reason: 'non_report_scratch_path_skipped' };
  }
  if (!existsSync(absReceipt)) {
    return { enqueued: false, reason: 'receipt_not_found' };
  }

  const nowUtc = isoUtcNow(input.nowUtc);
  const verdictDigest = sha256File(absReceipt);
  const triggerKind: TriggerKind =
    input.runStatus === 'completed' ? 'durable_completion' : 'early_stop';
  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION,
    suite: GBRAIN_EVALS_SUITE,
    scope: DEFAULT_SCOPE,
    run_id: sanitizeSafeId(input.category),
    authoritative_revision: sanitizeRevision(verdictDigest.slice(0, 12)),
    trigger_kind: triggerKind,
    manifest_digest: verdictDigest,
    evidence_digest: verdictDigest,
    verdict_digest: verdictDigest,
    producer_id: `gbrain-evals-${input.sourceHook}`,
    enqueued_at_utc: nowUtc,
    retention_expires_at_utc: addDaysUtc(nowUtc, 7),
    is_discovery_output: false,
  };

  const queueDir = resolve(repoRoot, explicitQueueDir ?? 'eval/reports/.feature-finding');
  mkdirSync(queueDir, { recursive: true });
  const queueFile = join(queueDir, 'pending-queue.jsonl');
  const entry: PendingQueueEntry = {
    envelope,
    study_rel_path: relReceipt.startsWith('..') ? basename(absReceipt) : relReceipt,
    queued_by: input.sourceHook,
    enqueued_at_utc: nowUtc,
  };
  appendFileSync(queueFile, JSON.stringify(entry) + '\n');
  return { enqueued: true, reason: 'enqueued', queue_file: queueFile, envelope };
}

/**
 * Nightly missing-result reconciliation: scans terminal manifests/receipts under a directory
 * and reconciles every eligible terminal run missing from coordinator claims.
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
}): {
  scanned: number;
  newly_reconciled: number;
  already_claimed: number;
  failed: number;
  results: Array<{ path: string; status: string; claim_key?: string }>;
} {
  const results: Array<{ path: string; status: string; claim_key?: string }> = [];
  let newlyReconciled = 0;
  let alreadyClaimed = 0;
  let failed = 0;

  for (const p of options.manifestPaths) {
    try {
      const parsed = parseRepoStudyArtifact(p, options.repoRoot);
      const scope = options.scope ?? DEFAULT_SCOPE;
      const claimKey = `${scope}::claim::${GBRAIN_EVALS_SUITE}::${parsed.run_id}::${parsed.authoritative_revision}`;
      if (options.coordinator.claims.has(claimKey) && options.coordinator.claims.get(claimKey)!.active_generation !== null) {
        alreadyClaimed += 1;
        results.push({ path: p, status: 'already_claimed', claim_key: claimKey });
        continue;
      }
      const res = runAdapterOnStudy({
        studyPath: p,
        coordinator: options.coordinator,
        repoRoot: options.repoRoot,
        scope,
        producerId: 'gbrain-evals-nightly',
        audiences: options.audiences,
        auth: options.auth,
        nowUtc: options.nowUtc,
        canonicalDir: options.canonicalDir,
        allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
        triggerKindOverride: 'nightly_reconcile',
      });
      if (res.ok) {
        newlyReconciled += 1;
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

  return {
    scanned: options.manifestPaths.length,
    newly_reconciled: newlyReconciled,
    already_claimed: alreadyClaimed,
    failed,
    results,
  };
}

/**
 * Weekly cross-suite synthesis hook: ingests cleared peer-suite summary contributions
 * (pointer-only, zero private traces) and returns recurring mechanisms cleared for the common audience.
 */
export function runWeeklyCrossSuiteSynthesis(options: {
  coordinator: GBrainFeatureFindingCoordinator;
  scope: string;
  requiredCommonAudience: string;
  auth: AuthPolicy;
  peerClearedContributions?: Array<{
    envelope: TriggerEnvelope;
    contributions: FindingContribution[];
    nowUtc: string;
  }>;
}): {
  scope: string;
  common_audience: string;
  recurring_mechanisms: WeeklySynthesisRow[];
  peer_claims_ingested: number;
} {
  let peerIngested = 0;
  for (const peer of options.peerClearedContributions ?? []) {
    const claim = options.coordinator.claimRun(peer.envelope, options.auth, peer.nowUtc);
    if (claim.status === 'claimed' || claim.status === 'existing') {
      const commit = options.coordinator.commitAnalysis({
        claim_key: claim.claim_key!,
        analysis_generation: peer.contributions[0]?.analysis_generation ?? formatAnalysisGeneration('peer-1.0.0'),
        skill_sha256: CANONICAL_SKILL_SHA256,
        verdict_digest_after: peer.envelope.verdict_digest,
        trace_available: true,
        contributions: peer.contributions,
        auth: options.auth,
        nowUtc: peer.nowUtc,
      });
      if (commit.ok) peerIngested += 1;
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
  };
}

export function discoverTerminalReceiptPaths(reportsDir: string, repoRoot: string = process.cwd()): string[] {
  const abs = resolve(repoRoot, reportsDir);
  if (!existsSync(abs)) return [];
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue; // Never walk .feature-finding discovery outputs (zero recursion).
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && (ent.name === 'receipt.json' || ent.name === 'receipt-public.json')) {
        found.push(relative(repoRoot, full));
      }
    }
  };
  walk(abs, 0);
  return found.sort();
}

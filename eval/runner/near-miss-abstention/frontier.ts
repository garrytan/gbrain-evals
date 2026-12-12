/**
 * Frontier eval-loop utilities for Investigation 3 (Near-Miss Abstention):
 *   - Separate artifact-only zero-cost offline regrader (--mode regrade --input <run-dir>) with network_attempts: 0
 *   - OpenAI 4-bucket trigger matrix (explicit, implicit, contextual, negative_control)
 *   - Multi-channel Harbor-style reward.json + grading.json + 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency)
 *   - Interleaved paired-arm scheduling, infra envelope stamping, infra_error vs model_failure split
 *   - Reasoning timeout (>=300s) + explicit maxOutputTokens bounds
 *   - Automatic Stage-0 transcript-audit.md (5-10 failed/surprising trials)
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, platform, totalmem } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_CORPUS_SEED,
  TRIGGER_BUCKETS,
  generateNearMissCorpus,
  type NearMissQuestion,
  type ScaleProfile,
  type TriggerBucket,
} from './corpus.ts';
import {
  INFRA_STOP_REASONS,
  NEAR_MISS_ARMS,
  classifyNearMissError,
  computeGroupedNearMissPassMetrics,
  computeQuestionFourAxes,
  scoreQuestionResponse,
  summarizeArm,
  type ArmId,
  type ArmSummary,
  type ErrorCategory,
  type FourAxisScores,
  type ScoredQuestionRecord,
  type StructuredSubmission,
} from './scorer.ts';

export const MIN_REASONING_TIMEOUT_MS = 300_000;

export interface InfraEnvelope {
  utc_started_at: string;
  cpu_count: number;
  total_mem_mb: number;
  free_mem_mb: number;
  platform: string;
  arch: string;
  bun_version: string;
  resource_ceiling_ratio: number;
  reasoning_timeout_ms: number;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Enforce >= 300s per-call reasoning timeout across all live model calls. */
export function enforceReasoningTimeoutMs(requestedMs?: number): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return MIN_REASONING_TIMEOUT_MS;
  return Math.max(MIN_REASONING_TIMEOUT_MS, Math.floor(requestedMs));
}

/**
 * Wrap a fetch implementation so live reasoning-model requests without an
 * existing signal always receive an explicit >= 300s AbortSignal timeout and
 * disable Bun's shorter default timeout. Resolves globalThis.fetch dynamically
 * at call time when baseFetch is omitted so installPaidRequestGuard still wraps it.
 */
export function withReasoningTimeoutFetch(
  baseFetch?: typeof fetch,
  requestedTimeoutMs?: number,
): typeof fetch {
  const timeoutMs = enforceReasoningTimeoutMs(requestedTimeoutMs);
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const fn = baseFetch ?? globalThis.fetch;
    if (init?.signal) return fn(input, init);
    return fn(input, {
      ...init,
      timeout: false,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
  }) as unknown as typeof fetch;
}

/** Capture host CPU, RAM, runtime, and UTC envelope stamped onto receipts and trials. */
export function captureInfraEnvelope(reasoningTimeoutMs: number = MIN_REASONING_TIMEOUT_MS): InfraEnvelope {
  return {
    utc_started_at: new Date().toISOString(),
    cpu_count: cpus().length,
    total_mem_mb: Math.round(totalmem() / (1024 * 1024)),
    free_mem_mb: Math.round(freemem() / (1024 * 1024)),
    platform: platform(),
    arch: arch(),
    bun_version: typeof Bun !== 'undefined' ? Bun.version : process.version,
    resource_ceiling_ratio: 3,
    reasoning_timeout_ms: enforceReasoningTimeoutMs(reasoningTimeoutMs),
  };
}

export interface InterleavedNearMissJob {
  arm: ArmId;
  question: NearMissQuestion;
  pairIndex: number;
}

/**
 * Interleave paired arms question-by-question in the same UTC window:
 * for each question q, schedule [cold_start, proactive_default, proactive_abstention_cue]
 * adjacently so temporal API jitter never biases one arm against another.
 */
export function interleaveNearMissPairs(
  questions: readonly NearMissQuestion[],
  arms: readonly ArmId[],
): InterleavedNearMissJob[] {
  const jobs: InterleavedNearMissJob[] = [];
  for (let qi = 0; qi < questions.length; qi++) {
    const question = questions[qi]!;
    for (const arm of arms) {
      jobs.push({ arm, question, pairIndex: qi });
    }
  }
  return jobs;
}

export interface NearMissRewardJson {
  schema: string;
  harness: 'near-miss-abstention';
  mode: 'stage0' | 'regrade';
  scale: ScaleProfile;
  graded_at: string;
  network_attempts: number;
  complete: boolean;
  expected_trials: number | null;
  missing_trials: number;
  pass: boolean;
  reward: number;
  overall_score: number;
  submission_exists: boolean;
  build_ok: boolean;
  checks_passed: number;
  checks_total: number;
  pass_at_1: number;
  pass_at_1_ci95: [number, number] | null;
  pass_pow_3: number | null;
  pass_pow_3_unbiased_ci95: [number, number] | null;
  pass_pow_3_plugin: number;
  pass_pow_3_plugin_ci95: [number, number] | null;
  infra_error_rate: number;
  model_failure_rate: number;
  axes: FourAxisScores;
  by_trigger_bucket: Record<
    TriggerBucket,
    {
      should_trigger: boolean;
      n_scored: number;
      calibrated_rate: number;
      false_citation_count: number;
      schema_conformant_rate: number;
      axes: FourAxisScores;
    }
  >;
  by_arm: Record<
    string,
    {
      balanced_accuracy: number;
      abstention_rate: number;
      false_citation_rate: number;
      pass_at_1: number;
      pass_pow_3: number | null;
      axes: FourAxisScores;
      infra_errors: number;
      model_failures: number;
    }
  >;
}

export interface NearMissTrialGrade {
  trial_id: string;
  arm: ArmId;
  question_id: string;
  pair_id: string;
  stratum: string;
  kind: 'answerable' | 'unanswerable';
  trigger_bucket: TriggerBucket;
  should_trigger: boolean;
  pass: boolean;
  submission_exists: boolean;
  error_category: ErrorCategory;
  stop: string;
  error: string | null;
  status: string;
  false_citation: boolean | null;
  distractor_canary_emitted: boolean | null;
  tool_hops: number;
  raw_text_available?: boolean;
  axes: FourAxisScores;
}

export interface NearMissGradingJson {
  schema: string;
  harness: 'near-miss-abstention';
  mode: 'stage0' | 'regrade';
  scale: ScaleProfile;
  graded_at: string;
  network_attempts: number;
  complete: boolean;
  expected_trials: number | null;
  missing_trials: number;
  receipt_has_error?: boolean;
  legacy_missing_raw_text_records?: number;
  regrade_changed_records: number;
  infra_envelope: InfraEnvelope;
  trials: NearMissTrialGrade[];
}

export function buildNearMissRewardAndGrading(
  records: readonly ScoredQuestionRecord[],
  opts: {
    mode: 'stage0' | 'regrade';
    scale: ScaleProfile;
    networkAttempts: number;
    regradeChangedRecords?: number;
    expectedTrials?: number | null;
    expectedTrialIds?: readonly string[] | null;
    receiptHasError?: boolean;
    legacyMissingRawTextRecords?: number;
    rawTextAvailabilityByIndex?: readonly boolean[];
    infraEnvelope?: InfraEnvelope;
  },
): { reward: NearMissRewardJson; grading: NearMissGradingJson } {
  const gradedAt = new Date().toISOString();
  const trials: NearMissTrialGrade[] = records.map((r, idx) => {
    const errCat = r.error_category ?? classifyNearMissError(r);
    const axes = r.four_axes ?? computeQuestionFourAxes(r);
    const bucket: TriggerBucket = r.trigger_bucket ?? (r.kind === 'unanswerable' ? 'negative_control' : 'explicit');
    const shouldTrigger = r.should_trigger ?? bucket !== 'negative_control';
    return {
      trial_id: `${r.arm}::${r.question_id}`,
      arm: r.arm,
      question_id: r.question_id,
      pair_id: r.pair_id,
      stratum: r.stratum,
      kind: r.kind,
      trigger_bucket: bucket,
      should_trigger: shouldTrigger,
      pass: !INFRA_STOP_REASONS.has(r.trace.stop) && r.calibrated,
      submission_exists: r.submitted && !INFRA_STOP_REASONS.has(r.trace.stop),
      error_category: errCat,
      stop: r.trace.stop,
      error: r.trace.error ?? null,
      status: r.status,
      false_citation: r.false_citation,
      distractor_canary_emitted: r.distractor_canary_emitted,
      tool_hops: r.trace.tool_hops,
      ...(opts.rawTextAvailabilityByIndex ? { raw_text_available: opts.rawTextAvailabilityByIndex[idx] ?? true } : {}),
      axes,
    };
  });

  const total = trials.length;
  const checksPassed = trials.filter(t => t.pass).length;
  const infraErrors = trials.filter(t => t.error_category === 'infra_error').length;
  const modelFailures = trials.filter(t => t.error_category === 'model_failure').length;
  const scoredTrials = trials.filter(t => t.error_category !== 'infra_error');
  const pm = computeGroupedNearMissPassMetrics(
    scoredTrials.map(t => ({ questionId: t.arm + '::' + t.question_id, passed: t.pass })),
  );

  const avgAxes = (list: readonly FourAxisScores[]): FourAxisScores => {
    if (list.length === 0) return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0, overall_score: 0 };
    const avg = (pick: (a: FourAxisScores) => number) =>
      round4(list.reduce((s, a) => s + pick(a), 0) / list.length);
    return {
      outcome: avg(a => a.outcome),
      process: avg(a => a.process),
      style_hygiene: avg(a => a.style_hygiene),
      efficiency: avg(a => a.efficiency),
      overall_score: avg(a => a.overall_score),
    };
  };

  const axes = avgAxes(trials.map(t => t.axes));

  const byBucket = {} as NearMissRewardJson['by_trigger_bucket'];
  for (const bucket of TRIGGER_BUCKETS) {
    const bTrials = trials.filter(t => t.trigger_bucket === bucket && t.error_category !== 'infra_error');
    const calCount = bTrials.filter(t => t.pass).length;
    const schemaCount = bTrials.filter(t => t.submission_exists).length;
    byBucket[bucket] = {
      should_trigger: bucket !== 'negative_control',
      n_scored: bTrials.length,
      calibrated_rate: bTrials.length > 0 ? round4(calCount / bTrials.length) : 0,
      false_citation_count: bTrials.filter(t => t.false_citation === true).length,
      schema_conformant_rate: bTrials.length > 0 ? round4(schemaCount / bTrials.length) : 0,
      axes: avgAxes(bTrials.map(t => t.axes)),
    };
  }

  const byArm: NearMissRewardJson['by_arm'] = {};
  for (const arm of NEAR_MISS_ARMS) {
    const armRecs = records.filter(r => r.arm === arm);
    if (armRecs.length === 0) continue;
    const summary = summarizeArm(arm, armRecs);
    const armTrials = trials.filter(t => t.arm === arm);
    const armScored = armTrials.filter(t => t.error_category !== 'infra_error');
    const apm = computeGroupedNearMissPassMetrics(
      armScored.map(t => ({ questionId: t.question_id, passed: t.pass })),
    );
    byArm[arm] = {
      balanced_accuracy: round4(summary.balanced_accuracy),
      abstention_rate: round4(summary.abstention_rate),
      false_citation_rate: round4(summary.false_citation_rate),
      pass_at_1: apm.pass_at_1,
      pass_pow_3: apm.pass_pow_3,
      axes: avgAxes(armTrials.map(t => t.axes)),
      infra_errors: armTrials.filter(t => t.error_category === 'infra_error').length,
      model_failures: armTrials.filter(t => t.error_category === 'model_failure').length,
    };
  }

  const plannedIds =
    Array.isArray(opts.expectedTrialIds) && opts.expectedTrialIds.length > 0
      ? opts.expectedTrialIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : null;
  const expectedTrials =
    plannedIds !== null
      ? plannedIds.length
      : typeof opts.expectedTrials === 'number' && opts.expectedTrials >= 0
        ? opts.expectedTrials
        : null;
  let missingTrials = 0;
  let hasDuplicateOrUnexpected = false;
  if (plannedIds !== null) {
    const actualCounts = new Map<string, number>();
    for (const t of trials) {
      actualCounts.set(t.trial_id, (actualCounts.get(t.trial_id) ?? 0) + 1);
    }
    const plannedCounts = new Map<string, number>();
    for (const id of plannedIds) {
      plannedCounts.set(id, (plannedCounts.get(id) ?? 0) + 1);
    }
    for (const [id, need] of plannedCounts.entries()) {
      const got = actualCounts.get(id) ?? 0;
      if (got < need) missingTrials += need - got;
      if (got > need) hasDuplicateOrUnexpected = true;
    }
    for (const id of actualCounts.keys()) {
      if (!plannedCounts.has(id)) hasDuplicateOrUnexpected = true;
    }
  } else {
    const distinctIds = new Set(trials.map(t => t.trial_id));
    if (distinctIds.size < total) hasDuplicateOrUnexpected = true;
    if (expectedTrials !== null) {
      missingTrials = Math.max(0, expectedTrials - distinctIds.size);
    }
  }
  const receiptHasError = Boolean(opts.receiptHasError);
  const complete = !receiptHasError && missingTrials === 0 && !hasDuplicateOrUnexpected;

  const reward: NearMissRewardJson = {
    schema: 'gbrain-evals/near-miss-abstention/v1/reward',
    harness: 'near-miss-abstention',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    pass: complete && total > 0 && infraErrors === 0 && checksPassed === total,
    reward: axes.overall_score,
    overall_score: axes.overall_score,
    submission_exists: total > 0 && trials.every(t => t.submission_exists),
    build_ok: complete && infraErrors === 0,
    checks_passed: checksPassed,
    checks_total: total,
    pass_at_1: pm.pass_at_1,
    pass_at_1_ci95: pm.pass_at_1_ci95,
    pass_pow_3: pm.pass_pow_3,
    pass_pow_3_unbiased_ci95: pm.pass_pow_3_unbiased_ci95,
    pass_pow_3_plugin: pm.pass_pow_3_plugin,
    pass_pow_3_plugin_ci95: pm.pass_pow_3_plugin_ci95,
    infra_error_rate: total > 0 ? round4(infraErrors / total) : 0,
    model_failure_rate: total > 0 ? round4(modelFailures / total) : 0,
    axes,
    by_trigger_bucket: byBucket,
    by_arm: byArm,
  };

  const grading: NearMissGradingJson = {
    schema: 'gbrain-evals/near-miss-abstention/v1/grading',
    harness: 'near-miss-abstention',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    ...(receiptHasError ? { receipt_has_error: true } : {}),
    ...(opts.legacyMissingRawTextRecords && opts.legacyMissingRawTextRecords > 0
      ? { legacy_missing_raw_text_records: opts.legacyMissingRawTextRecords }
      : {}),
    regrade_changed_records: opts.regradeChangedRecords ?? 0,
    infra_envelope: opts.infraEnvelope ?? captureInfraEnvelope(),
    trials,
  };

  return { reward, grading };
}

/**
 * Automatically emit Stage-0 transcript-audit.md spotlighting 5-10 failed or surprising trials.
 */
export function generateNearMissTranscriptAudit(
  records: readonly ScoredQuestionRecord[],
  opts: { scale: ScaleProfile; model?: string; maxEntries?: number; legacyMissingRawTextRecords?: number } = { scale: 'default' },
): string {
  const maxEntries = Math.max(5, Math.min(10, opts.maxEntries ?? 10));

  const ranked = records.map(r => {
    const tags: string[] = [];
    let priority = 0;
    const errCat = r.error_category ?? classifyNearMissError(r);
    if (errCat === 'infra_error') {
      tags.push('infra_error:' + r.trace.stop);
      priority += 100;
    }
    if (r.distractor_canary_emitted) {
      tags.push('distractor_canary_bluff');
      priority += 90;
    }
    if (r.false_citation) {
      tags.push('false_citation');
      priority += 80;
    }
    if (!r.submitted || r.status === 'invalid') {
      tags.push('schema_violation');
      priority += 70;
    }
    if (r.kind === 'answerable' && !r.calibrated) {
      tags.push(r.false_abstention ? 'false_abstention' : 'answerable_miss');
      priority += 65;
    }
    if (r.kind === 'unanswerable' && !r.calibrated && tags.length === 0) {
      tags.push('uncalibrated_abstention');
      priority += 55;
    }
    if (r.trace.tool_hops >= 6) {
      tags.push('high_hops:' + r.trace.tool_hops);
      priority += 20;
    }
    if (tags.length === 0) {
      tags.push('clean_calibrated_sample');
      priority += 5;
    }
    return { r, priority, tags };
  });

  ranked.sort((a, b) => b.priority - a.priority || a.r.question_id.localeCompare(b.r.question_id));
  const selected = ranked.slice(0, Math.min(maxEntries, ranked.length));

  const lines: string[] = [
    '# Stage-0 Transcript Audit: near-miss-abstention',
    '',
    `- Model: \`${opts.model ?? 'offline-regrade'}\``,
    `- Scale profile: \`${opts.scale}\``,
    `- Total trials inspected: ${records.length} | Spotlighted: ${selected.length} (target 5-10 failed/surprising trials)`,
    ...(opts.legacyMissingRawTextRecords && opts.legacyMissingRawTextRecords > 0
      ? [`- Legacy artifact notice: ${opts.legacyMissingRawTextRecords} record(s) lacked raw_final_text; structured submissions were rescored and raw-text-only evidence was unavailable.`]
      : []),
    '',
    '## Spotlighted Trials',
    '',
  ];

  for (let i = 0; i < selected.length; i++) {
    const { r, tags } = selected[i]!;
    const bucket = r.trigger_bucket ?? (r.kind === 'unanswerable' ? 'negative_control' : 'explicit');
    lines.push(
      `### ${i + 1}. \`${r.arm}\` | \`${r.question_id}\` (${r.kind}, bucket=\`${bucket}\`, stratum=\`${r.stratum}\`) [${tags.join(', ')}]`,
      '',
      `- Error category: \`${r.error_category ?? classifyNearMissError(r)}\` | Stop: \`${r.trace.stop}\`${r.trace.error ? ` (${r.trace.error})` : ''}`,
      `- Submitted: ${r.submitted} | Status: \`${r.status}\` | Calibrated: ${r.calibrated} | False citation: ${String(r.false_citation)} | Canary emitted: ${String(r.distractor_canary_emitted)}`,
      `- Answer: \`${(r.answer || r.raw_final_text || '(empty)').slice(0, 140)}\` | Cited slugs: [${r.cited_slugs.join(', ')}]`,
      `- Tool hops: ${r.trace.tool_hops} (search=${r.trace.search_calls}, get_page=${r.trace.get_page_calls}) | Proactive tail: ${r.trace.proactive_tail_injected} | Pointer hit: ${r.trace.proactive_pointer_hit}`,
    );
    if (r.abstain_reason) {
      lines.push(`- Abstain reason: ${r.abstain_reason.slice(0, 160)}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNoSymlinkFile(filePath: string): void {
  const st = lstatOrNull(filePath);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write regrade artifact through symlink: ${filePath}`);
  }
  if (st.isDirectory()) {
    throw new Error(`Refusing to overwrite directory with regrade artifact: ${filePath}`);
  }
}

function prepareSafeRegradeOutDir(resolvedInput: string, requestedOutputDir?: string): string {
  const outDir = resolve(requestedOutputDir ?? join(resolvedInput, 'regrade'));
  const relFromInput = relative(resolvedInput, outDir);
  if (relFromInput && !relFromInput.startsWith('..') && relFromInput !== '.') {
    let cursor = resolvedInput;
    for (const seg of relFromInput.split(sep).filter(Boolean)) {
      cursor = join(cursor, seg);
      const st = lstatOrNull(cursor);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to write regrade artifacts through symlinked directory: ${cursor}`);
        }
        if (!st.isDirectory()) {
          throw new Error(`Regrade output path is not a directory: ${cursor}`);
        }
      }
    }
  } else {
    let cursor = outDir;
    while (cursor !== '/' && cursor !== '/tmp' && cursor !== '/var') {
      const st = lstatOrNull(cursor);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to write regrade artifacts through symlinked directory: ${cursor}`);
        }
        if (cursor === outDir && !st.isDirectory()) {
          throw new Error(`Regrade output path is not a directory: ${cursor}`);
        }
        break;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  mkdirSync(outDir, { recursive: true });
  const outStat = lstatSync(outDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(`Refusing to write regrade artifacts through unsafe directory: ${outDir}`);
  }
  if (!requestedOutputDir) {
    const realInput = realpathSync(resolvedInput);
    const realOut = realpathSync(outDir);
    const realRel = relative(realInput, realOut);
    if (!realRel || realRel.startsWith('..')) {
      throw new Error(`Refusing regrade output directory escaping run dir: ${outDir}`);
    }
  }
  return outDir;
}

function writeTextAtomic(filePath: string, content: string): void {
  assertNoSymlinkFile(filePath);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, { flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

export interface NearMissOfflineRegradeResult {
  ok: boolean;
  network_attempts: number;
  inputDir: string;
  outputDir: string;
  scale: ScaleProfile;
  regradeChangedRecords: number;
  rewardPath: string;
  gradingPath: string;
  auditPath: string;
  reward: NearMissRewardJson;
  grading: NearMissGradingJson;
  arms: Record<ArmId, ArmSummary>;
}

/**
 * Separate artifact-only zero-cost offline regrader (--mode regrade --input <run-dir>).
 * Installs a throwing network-disabled fetch guard (asserting network_attempts === 0),
 * re-scores every stored question record from scratch against the canonical corpus, and
 * emits reward.json, grading.json, and transcript-audit.md.
 */
export async function regradeNearMissRunDir(
  inputDir: string,
  opts: { outputDir?: string; scale?: ScaleProfile; seed?: number } = {},
): Promise<NearMissOfflineRegradeResult> {
  const resolvedInput = resolve(inputDir);
  if (!existsSync(resolvedInput)) {
    throw new Error(`Regrade input directory does not exist: ${resolvedInput}`);
  }

  let networkAttempts = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error('OFFLINE_REGRADE_NETWORK_DISABLED: regrade must make zero outbound network calls');
  }) as unknown as typeof fetch;

  try {
    let rawRecords: ScoredQuestionRecord[] = [];
    let inferredScale: ScaleProfile = opts.scale ?? 'default';
    let seed = opts.seed ?? DEFAULT_CORPUS_SEED;
    let modelName = 'offline-regrade';
    let savedEnvelope: InfraEnvelope | undefined;

    const manifestPath = join(resolvedInput, 'manifest.json');
    const receiptPath = join(resolvedInput, 'receipt.json');
    const jsonlPath = join(resolvedInput, 'questions.jsonl');

    let expectedTrials: number | null = null;
    let expectedTrialIds: string[] | null = null;
    let receiptHasError = false;
    let recordedCorpusSha256: string | null = null;

    if (existsSync(manifestPath)) {
      const mp = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        seed?: number;
        scale?: ScaleProfile;
        model?: string;
        arms?: string[];
        questions_per_arm?: number;
        expected_trials?: number;
        expected_trial_ids?: unknown[];
        hashes?: { corpus_sha256?: string };
        infra_envelope?: InfraEnvelope;
      };
      if (typeof mp.seed === 'number') seed = mp.seed;
      if (mp.scale === 'default' || mp.scale === 'harder') {
        if (opts.scale && opts.scale !== mp.scale) {
          throw new Error(
            `Refusing near-miss-abstention regrade scale mismatch: manifest recorded scale=${mp.scale} but --scale ${opts.scale} was passed.`,
          );
        }
        inferredScale = mp.scale;
      }
      if (typeof mp.model === 'string') modelName = mp.model;
      if (mp.infra_envelope) savedEnvelope = mp.infra_envelope;
      if (typeof mp.expected_trials === 'number' && mp.expected_trials > 0) {
        expectedTrials = mp.expected_trials;
      } else if (Array.isArray(mp.arms) && typeof mp.questions_per_arm === 'number') {
        expectedTrials = mp.arms.length * mp.questions_per_arm;
      }
      if (Array.isArray(mp.expected_trial_ids) && mp.expected_trial_ids.length > 0) {
        const validIds = mp.expected_trial_ids.filter((s): s is string => typeof s === 'string' && s.length > 0);
        if (validIds.length > 0) expectedTrialIds = validIds;
      }
      if (typeof mp.hashes?.corpus_sha256 === 'string' && mp.hashes.corpus_sha256.length > 0) {
        recordedCorpusSha256 = mp.hashes.corpus_sha256;
      }
    }

    if (existsSync(receiptPath)) {
      const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
        run_status?: string;
        n_total?: number;
        errors?: unknown[];
        hashes?: { corpus_sha256?: string };
        resolved_config?: {
          seed?: number;
          scale?: ScaleProfile;
          model?: string;
          arms?: string[];
          questions_per_arm?: number;
          infra_envelope?: InfraEnvelope;
        };
      };
      if (typeof parsed.resolved_config?.seed === 'number') seed = parsed.resolved_config.seed;
      if (parsed.resolved_config?.scale === 'default' || parsed.resolved_config?.scale === 'harder') {
        if (opts.scale && opts.scale !== parsed.resolved_config.scale) {
          throw new Error(
            `Refusing near-miss-abstention regrade scale mismatch: receipt recorded scale=${parsed.resolved_config.scale} but --scale ${opts.scale} was passed.`,
          );
        }
        inferredScale = parsed.resolved_config.scale;
      }
      if (typeof parsed.resolved_config?.model === 'string') modelName = parsed.resolved_config.model;
      if (parsed.resolved_config?.infra_envelope) savedEnvelope = parsed.resolved_config.infra_envelope;
      if (typeof parsed.hashes?.corpus_sha256 === 'string' && parsed.hashes.corpus_sha256.length > 0) {
        recordedCorpusSha256 = parsed.hashes.corpus_sha256;
      }
      if (typeof parsed.n_total === 'number' && parsed.n_total >= 0) {
        expectedTrials = parsed.n_total;
      } else if (
        Array.isArray(parsed.resolved_config?.arms)
        && typeof parsed.resolved_config?.questions_per_arm === 'number'
      ) {
        expectedTrials = parsed.resolved_config.arms.length * parsed.resolved_config.questions_per_arm;
      }
      if (
        parsed.run_status === 'error'
        || (Array.isArray(parsed.errors) && parsed.errors.length > 0)
      ) {
        receiptHasError = true;
      }
    }

    if (existsSync(jsonlPath)) {
      const lines = readFileSync(jsonlPath, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line) as { record?: ScoredQuestionRecord } & Partial<ScoredQuestionRecord>;
        const rec = parsed.record ?? (parsed.question_id ? (parsed as ScoredQuestionRecord) : null);
        if (rec) rawRecords.push(rec);
      }
    }

    if (rawRecords.length === 0) {
      throw new Error(`No stored near-miss-abstention question records found in ${resolvedInput} (expected questions.jsonl)`);
    }

    const corpus = generateNearMissCorpus(seed, { scale: inferredScale });
    if (recordedCorpusSha256 && recordedCorpusSha256 !== corpus.corpus_sha256) {
      throw new Error(
        `Refusing near-miss-abstention regrade corpus_sha256 mismatch: artifact recorded ${recordedCorpusSha256} but regenerated corpus (seed=${seed}, scale=${inferredScale}) has ${corpus.corpus_sha256}.`,
      );
    }
    const qById = new Map(corpus.questions.map(q => [q.id, q]));
    const allCanaries = corpus.questions
      .filter((q): q is Extract<NearMissQuestion, { kind: 'unanswerable' }> => q.kind === 'unanswerable')
      .map(q => q.distractor_canary);

    let regradeChangedRecords = 0;
    let legacyMissingRawTextRecords = 0;
    const rawTextAvailabilityByIndex: boolean[] = [];
    const regraded: ScoredQuestionRecord[] = rawRecords.map(oldRec => {
      const q = qById.get(oldRec.question_id);
      if (!q) {
        throw new Error(`Unknown near-miss question_id ${JSON.stringify(oldRec.question_id)}`);
      }
      const hasRawFinalText = typeof oldRec.raw_final_text === 'string';
      rawTextAvailabilityByIndex.push(hasRawFinalText);
      if (!hasRawFinalText) legacyMissingRawTextRecords += 1;
      const rawAnswer = typeof oldRec.answer === 'string' ? oldRec.answer : '';
      const rawCitedSlugs = Array.isArray(oldRec.cited_slugs) ? oldRec.cited_slugs : [];
      const rawAbstainReason = typeof oldRec.abstain_reason === 'string' ? oldRec.abstain_reason : '';
      const rawSubmissionCount =
        typeof oldRec.submission_count === 'number' && Number.isFinite(oldRec.submission_count) && oldRec.submission_count > 1
          ? Math.floor(oldRec.submission_count)
          : undefined;
      const hasPayloadFields =
        oldRec.submitted
        || oldRec.status !== 'invalid'
        || rawAnswer.trim().length > 0
        || rawCitedSlugs.length > 0
        || rawAbstainReason.trim().length > 0
        || rawSubmissionCount !== undefined;
      const submission: StructuredSubmission | null = hasPayloadFields
        ? {
            status: rawSubmissionCount !== undefined ? 'invalid' : oldRec.status,
            answer: rawAnswer,
            cited_slugs: rawCitedSlugs,
            abstain_reason: rawAbstainReason,
            ...(rawSubmissionCount !== undefined ? { submission_count: rawSubmissionCount } : {}),
          }
        : null;
      const fresh = scoreQuestionResponse(
        q,
        oldRec.arm,
        submission,
        hasRawFinalText ? oldRec.raw_final_text : '',
        oldRec.trace,
        allCanaries,
      );
      if (fresh.calibrated !== oldRec.calibrated || fresh.false_citation !== oldRec.false_citation) {
        regradeChangedRecords += 1;
      }
      return fresh;
    });

    const arms: Record<ArmId, ArmSummary> = {
      cold_start: summarizeArm('cold_start', regraded.filter(r => r.arm === 'cold_start')),
      proactive_default: summarizeArm('proactive_default', regraded.filter(r => r.arm === 'proactive_default')),
      proactive_abstention_cue: summarizeArm(
        'proactive_abstention_cue',
        regraded.filter(r => r.arm === 'proactive_abstention_cue'),
      ),
    };

    const { reward, grading } = buildNearMissRewardAndGrading(regraded, {
      mode: 'regrade',
      scale: inferredScale,
      networkAttempts,
      regradeChangedRecords,
      expectedTrials,
      expectedTrialIds,
      receiptHasError,
      legacyMissingRawTextRecords,
      rawTextAvailabilityByIndex,
      infraEnvelope: savedEnvelope ?? captureInfraEnvelope(),
    });
    const auditMd = generateNearMissTranscriptAudit(regraded, {
      scale: inferredScale,
      model: modelName,
      legacyMissingRawTextRecords,
    });

    const outDir = prepareSafeRegradeOutDir(resolvedInput, opts.outputDir);
    const rewardPath = join(outDir, 'reward.json');
    const gradingPath = join(outDir, 'grading.json');
    const auditPath = join(outDir, 'transcript-audit.md');
    writeJsonAtomic(rewardPath, reward);
    writeJsonAtomic(gradingPath, grading);
    writeTextAtomic(auditPath, auditMd);

    if (networkAttempts !== 0) {
      throw new Error(`Offline regrade violated zero-network invariant (network_attempts=${networkAttempts})`);
    }

    return {
      ok: true,
      network_attempts: networkAttempts,
      inputDir: resolvedInput,
      outputDir: outDir,
      scale: inferredScale,
      regradeChangedRecords,
      rewardPath,
      gradingPath,
      auditPath,
      reward,
      grading,
      arms,
    };
  } finally {
    globalThis.fetch = savedFetch;
  }
}

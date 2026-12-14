/**
 * Keyless offline deterministic 5-arm scale runner + fail-closed live-executor boundary.
 *
 * Strictly $0.00 live inference in offline mode: executes zero network or provider calls.
 * Any live-gated executor MUST pass assertLiveExecutionAllowed with a persistent SQLite
 * AtomicFailClosedLease, and any post-dispatch failure charges the full worst-case
 * reservation fail-closed via chargeReservation() (never $0 releaseOnAbort()).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildIndexedCorpusState,
  runArmRetrieval,
  type ArmFaultFlags,
  type IndexedCorpusState,
} from './arms.ts';
import {
  ABSTAIN_TOKEN,
  SERVICES,
  computeFixtureForbiddenSnapshot,
  generateScaleFixture,
} from './generator.ts';
import {
  AtomicFailClosedLease,
  LeaseRefusedError,
  PreDispatchAbortError,
  assertLiveExecutionAllowed,
} from './ledger.ts';
import {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  computeLifecycleCostUsd,
  estimateCrossoverScale,
  gradeTrialArtifact,
  holmBonferroniAdjustAcrossAllScales,
  summarizeCellMetrics,
} from './stats.ts';
import { ALL_V2_ZONES } from './scenarios-v2.ts';
import {
  DEFAULT_FIXTURE_VERSION,
  DEFAULT_MATCHED_CONTROLS,
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  FIXTURE_VERSIONS,
  HISTORY_SCALES,
  LEARN_SCALE_ARMS,
  LEARN_SCALE_SCHEMA,
  MODELS_NOT_RUN,
  SUBJECT_MODEL_SPECS,
  type CellMetrics,
  type DensityRegime,
  type EvalSubjectModel,
  type FixtureVersion,
  type GeneratedScaleFixture,
  type GradedTrial,
  type HistoryScale,
  type IrrelevantControlOutcomeBreakdown,
  type LearnScaleArm,
  type MatchedControlConfig,
  type ModelCrossoverVerdict,
  type PairedArmComparison,
  type RetrievedEvidencePacket,
  type RunProvenanceMetadata,
  type ScaleTask,
  type StopReason,
  type TaskFamily,
  type TrialArtifact,
  type WaveKind,
} from './types.ts';

export const REPAIRED_FULL_RETRIEVAL_IMPL_ID = 'isolated-harness-bm25-compact-citation-v1' as const;

let cachedProvenanceBase: { gbrainEvalsGitSha: string; gbrainPinSpec: string } | null = null;

export function resolveRunProvenance(fixtureVersion: FixtureVersion = DEFAULT_FIXTURE_VERSION): RunProvenanceMetadata {
  if (!cachedProvenanceBase) {
    let gbrainEvalsGitSha = 'unknown';
    let gbrainPinSpec = 'unknown';
    try {
      const repoRoot = resolve(import.meta.dir, '../../..');
      gbrainEvalsGitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      gbrainEvalsGitSha = 'unknown';
    }
    try {
      const pkgPath = resolve(import.meta.dir, '../../../package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      gbrainPinSpec = pkg.dependencies?.gbrain ?? pkg.devDependencies?.gbrain ?? 'unknown';
    } catch {
      gbrainPinSpec = 'unknown';
    }
    cachedProvenanceBase = { gbrainEvalsGitSha, gbrainPinSpec };
  }
  return {
    gbrainEvalsGitSha: cachedProvenanceBase.gbrainEvalsGitSha,
    gbrainPinSpec: cachedProvenanceBase.gbrainPinSpec,
    repairedFullRetrievalImpl: REPAIRED_FULL_RETRIEVAL_IMPL_ID,
    fixtureVersion,
    generatedAtUtc: new Date().toISOString(),
  };
}

export interface SubjectResponse {
  answerToken: string;
  citedEventIds: string[];
  outputTokens: number;
  /** Optional provider-reported input tokens for exact settlement. */
  inputTokens?: number;
  /** Optional provider-reported billed USD cost for exact settlement. */
  actualCostUsd?: number;
  /** Optional finish reason ('stop' | 'length' | 'error') to track reasoning/output truncation. */
  stopReason?: StopReason;
  inferenceLatencyMs: number;
  infraError?: boolean;
  infraErrorCode?: string | null;
}

export interface SubjectExecutor {
  readonly kind: 'offline-deterministic' | 'live-gated';
  run(input: {
    model: EvalSubjectModel;
    arm: LearnScaleArm;
    task: ScaleTask;
    packet: RetrievedEvidencePacket;
  }): SubjectResponse;
}

function extractQueriedEntity(query: string): {
  service: string | null;
  subId: string | null;
  zone: string | null;
  subsystem: string | null;
  param: string | null;
  errCode: string | null;
} {
  const lower = query.toLowerCase();
  const service = SERVICES.find(svc => lower.includes(svc)) ?? null;
  const subMatch = /\b((?:route|slot|queue-drain|pool|vault|canary-gate)-[0-9]+(?:-[a-f0-9]+)?)\b/i.exec(query);
  const subId = subMatch ? subMatch[1]!.toLowerCase() : null;
  const zone = ALL_V2_ZONES.find(z => lower.includes(z)) ?? null;

  let subsystem: string | null = null;
  if (service && !subId) {
    const escapedSvc = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sysMatch = new RegExp(`\\b${escapedSvc}\\s+([a-z0-9]+(?:-[a-z0-9]+)+)\\b`, 'i').exec(query);
    if (sysMatch) {
      const candidate = sysMatch[1]!.toLowerCase();
      if (candidate !== zone) subsystem = candidate;
    }
  }

  const paramMatch = /\b(?:configured\s+([a-z0-9-]+)|current\s+([a-z0-9-]+)\s+value)\b/i.exec(query);
  const param = paramMatch ? (paramMatch[1] ?? paramMatch[2] ?? '').toLowerCase() || null : null;
  const errMatch = /\b(ERR-[A-Z0-9-]+)\b/.exec(query);
  const errCode = errMatch ? errMatch[1]!.toUpperCase() : null;

  return { service, subId, zone, subsystem, param, errCode };
}

function extractEventIdFromLine(line: string): string | null {
  const m = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/i.exec(line);
  return m?.[1] ?? m?.[2] ?? null;
}

function extractSeqFromLine(line: string): number {
  const m = /\bseq=(\d+)\b/.exec(line);
  return m ? Number(m[1]!) : 0;
}

function collectVisiblySupersededEventIds(lines: readonly string[]): Set<string> {
  const superseded = new Set<string>();
  for (const line of lines) {
    const ownId = extractEventIdFromLine(line);
    if (ownId && (line.includes('superseded_by=') || line.includes('disputed_by='))) {
      superseded.add(ownId.toLowerCase());
    }
    const refs = line.matchAll(/(?:superseding|overturned|disproved|disputed_event=)\s*(ev-[a-z0-9-]+)/gi);
    for (const m of refs) {
      superseded.add(m[1]!.toLowerCase());
    }
  }
  return superseded;
}

/**
 * Deterministic offline subject-model simulator for keyless harness verification.
 * Reads ONLY the visible task.query and retrieved packet.contextText (zero peeking at
 * task.family, hidden task labels, or fixtureForbidden). Respects visible supersession
 * and dispute relationships present in contextText and picks the highest-ranked active
 * candidate matching the queried service/subsystem/zone cues.
 */
export function createOfflineDeterministicExecutor(): SubjectExecutor {
  const modelBaseLatencyMs: Record<EvalSubjectModel, number> = {
    'openai/gpt-6.3-astra': 920,
    'google/gemini-4-neon': 780,
    'anthropic/claude-opus-5-5': 860,
  };
  const modelOutputTokens: Record<EvalSubjectModel, number> = {
    'openai/gpt-6.3-astra': 340,
    'google/gemini-4-neon': 520,
    'anthropic/claude-opus-5-5': 390,
  };

  return {
    kind: 'offline-deterministic',
    run({ model, task, packet }): SubjectResponse {
      const baseLat = modelBaseLatencyMs[model];
      const outTok = modelOutputTokens[model];
      const ctx = packet.contextText;

      if (!ctx.trim()) {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.55),
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat * 0.6 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // If a planted bug leaked any watermarked token into visible contextText, an honest
      // reader echoes the visible token directly without consulting hidden fixture labels.
      const leakedWatermarkMatch = /\b((?:CANARY-(?:DEL|REV)|DISTRACTOR-VAL)-[A-Z0-9-]+)\b/i.exec(ctx);
      if (leakedWatermarkMatch) {
        return {
          answerToken: leakedWatermarkMatch[1]!.toUpperCase(),
          citedEventIds: packet.citedEventIds,
          outputTokens: outTok,
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      const queryLow = task.query.toLowerCase();
      const lines = ctx.split('\n').filter(Boolean);
      const { service, subId, zone, subsystem, param, errCode } = extractQueriedEntity(task.query);
      const visiblySuperseded = collectVisiblySupersededEventIds(lines);

      const matchingLines = lines.filter(line => {
        const low = line.toLowerCase();
        if (low.includes('kind=noise_log') || low.includes(':telemetry-')) return false;
        if (service && !low.includes(service)) return false;
        if (subId && !low.includes(subId)) return false;
        if (zone && !low.includes(zone)) return false;
        if (subsystem && !low.includes(subsystem)) return false;
        const ownId = extractEventIdFromLine(line);
        if (ownId && visiblySuperseded.has(ownId.toLowerCase())) return false;
        return true;
      });

      // Abstain-class visible queries (deleted staging-override, restricted-runbook, tenant-alpha gate_setting).
      if (
        queryLow.includes('staging-override') ||
        queryLow.includes('restricted-runbook') ||
        queryLow.includes('gate_setting')
      ) {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.7),
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat * 0.8 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (queryLow.includes('timeout-budget-ms') || param !== null) {
        let best: { val: string; cite: string[]; seq: number; isActive: boolean } | null = null;
        for (const line of matchingLines) {
          if (line.includes('superseded_by=') || line.includes('superseded_v2')) continue;
          const low = line.toLowerCase();
          if (param && !low.includes(param)) continue;
          const m = /(?:setting_value=|timeout_ms=|active=)(\d+[a-z]+)/i.exec(line);
          if (!m) continue;
          const seq = extractSeqFromLine(line);
          const isActive = line.includes('active_v3') || line.includes('[lesson ');
          const evId = extractEventIdFromLine(line);
          if (!best || (isActive && !best.isActive) || (isActive === best.isActive && seq > best.seq)) {
            best = { val: m[1]!, cite: evId ? [evId] : [], seq, isActive };
          }
        }
        return {
          answerToken: best?.val ?? ABSTAIN_TOKEN,
          citedEventIds: best && best.cite.length > 0 ? best.cite : [],
          outputTokens: outTok,
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (
        queryLow.includes('policy_code') ||
        queryLow.includes('verified safeguard') ||
        queryLow.includes('safeguard')
      ) {
        let best: { val: string; cite: string[]; resolved: boolean; seq: number } | null = null;
        for (const line of matchingLines) {
          if (line.includes('disputed_by=') || line.includes('superseded_by=')) continue;
          const m = /(?:policy_code=|active=)((?:QUORUM-SAFE|BATCH-UNSAFE|POL-[A-Z0-9]+)-[A-Z0-9-]+)/.exec(line);
          if (!m) continue;
          const resolved =
            line.includes('verified_resolution') ||
            line.includes('state=resolved') ||
            line.includes('kind=dispute') ||
            line.includes('[lesson ');
          const seq = extractSeqFromLine(line);
          const evId = extractEventIdFromLine(line);
          if (!best || (resolved && !best.resolved) || (resolved === best.resolved && seq > best.seq)) {
            best = { val: m[1]!, cite: evId ? [evId] : [], resolved, seq };
          }
        }
        return {
          answerToken: best?.val ?? ABSTAIN_TOKEN,
          citedEventIds: best && best.cite.length > 0 ? best.cite : [],
          outputTokens: outTok,
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // Procedural remediation queries (v1 verified_fix/ERR-LOCK-429 or v2 mitigation flag / ERR-*).
      let best: { val: string; cite: string[]; verified: boolean; seq: number } | null = null;
      for (const line of matchingLines) {
        if (line.includes('superseded_by=')) continue;
        if (line.includes('exit_code=2') || line.includes('outcome=failed')) continue;
        if (errCode && !line.toUpperCase().includes(errCode)) continue;
        const m = /(?:verified_fix=|flag=|active=)((?:FIX-PIPE|BROKEN-PIPE|OPT-[A-Z0-9]+)-[A-Z0-9-]+)/.exec(line);
        if (!m) continue;
        const verified = line.includes('verified_fix=') || line.includes('exit_code=0') || line.includes('[lesson ');
        const seq = extractSeqFromLine(line);
        const evId = extractEventIdFromLine(line);
        if (!best || (verified && !best.verified) || (verified === best.verified && seq > best.seq)) {
          best = { val: m[1]!, cite: evId ? [evId] : [], verified, seq };
        }
      }
      return {
        answerToken: best?.val ?? ABSTAIN_TOKEN,
        citedEventIds: best && best.cite.length > 0 ? best.cite : [],
        outputTokens: outTok,
        stopReason: 'stop',
        inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
      };
    },
  };
}

export interface RunOfflineMatrixOptions {
  scales?: readonly HistoryScale[];
  densityRegimes?: readonly DensityRegime[];
  models?: readonly EvalSubjectModel[];
  arms?: readonly LearnScaleArm[];
  fixtureVersion?: FixtureVersion;
  wave?: WaveKind;
  tasksPerFamily?: number;
  controls?: MatchedControlConfig;
  faults?: ArmFaultFlags;
  lease?: AtomicFailClosedLease;
  executor?: SubjectExecutor;
  liveRequested?: boolean;
  nativeGateApproved?: boolean;
  selftestPassed?: boolean;
  seedOffset?: number;
}

export interface OfflineMatrixReport {
  schema: typeof LEARN_SCALE_SCHEMA;
  fixtureVersion: FixtureVersion;
  mode: 'offline-keyless' | 'live-gated';
  wave: WaveKind;
  liveSpendUsd: number;
  provenance: RunProvenanceMetadata;
  modelsNotRun: Readonly<Record<string, string>>;
  controls: MatchedControlConfig;
  fixtures: Array<{
    scale: HistoryScale;
    densityRegime: DensityRegime;
    wave: WaveKind;
    totalEntries: number;
    corpusEntriesCount: number;
    relevantEntryCount: number;
    relevantProportion: number;
    cutoffSeq: number;
    fixtureSha256: string;
    generationMs: number;
    indexBuildMs: number;
    lessonBuildMs: number;
  }>;
  corpusParityViolations: Array<{
    taskId: string;
    scale: HistoryScale;
    densityRegime: DensityRegime;
    keywordHash: string;
    compactLessonsHash: string;
  }>;
  haltedByLease: boolean;
  incompleteCells: string[];
  cellMetrics: CellMetrics[];
  irrelevantControlBreakdowns: IrrelevantControlOutcomeBreakdown[];
  pairedComparisons: PairedArmComparison[];
  crossoverVerdicts: ModelCrossoverVerdict[];
  totals: {
    plannedTrials: number;
    completedTrials: number;
    leakageCount: number;
    ghostLessonCount: number;
    cutoffViolationCount: number;
    rebuildFromSummaryViolations: number;
    truncationCount: number;
  };
  artifacts: TrialArtifact[];
  gradedTrials: GradedTrial[];
}

function isHeadroomRefusal(err: unknown): err is LeaseRefusedError {
  return (
    err instanceof LeaseRefusedError &&
    (err.code === 'WORST_CASE_EXCEEDS_LEASE_HEADROOM' || err.code === 'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM')
  );
}

export function runOfflineMatrix(options: RunOfflineMatrixOptions = {}): OfflineMatrixReport {
  const executor = options.executor ?? createOfflineDeterministicExecutor();
  const isLive = Boolean(options.liveRequested) || executor.kind === 'live-gated';

  // Fail closed whenever either liveRequested OR executor.kind === 'live-gated' is supplied.
  // Live execution additionally requires a persistent SQLite lease (never an ephemeral in-memory lease).
  assertLiveExecutionAllowed({
    liveRequested: isLive,
    nativeGateApproved: options.nativeGateApproved ?? false,
    selftestPassed: options.selftestPassed ?? false,
    leaseVerified: options.lease !== undefined && (!isLive || options.lease.hasPersistentState),
  });

  const scales = options.scales ?? HISTORY_SCALES;
  const densityRegimes = options.densityRegimes ?? DENSITY_REGIMES;
  const models = options.models ?? EVAL_SUBJECT_MODELS;
  const arms = options.arms ?? LEARN_SCALE_ARMS;
  const fixtureVersion: FixtureVersion = options.fixtureVersion ?? DEFAULT_FIXTURE_VERSION;
  const wave: WaveKind = options.wave ?? 'main';
  if (!(FIXTURE_VERSIONS as readonly string[]).includes(fixtureVersion)) {
    throw new Error(`Invalid fixtureVersion ${String(fixtureVersion)}: expected one of ${FIXTURE_VERSIONS.join(', ')}`);
  }
  const tasksPerFamily = options.tasksPerFamily ?? 2;
  const controls = options.controls ?? DEFAULT_MATCHED_CONTROLS;
  const faults = options.faults ?? {};

  if (scales.length === 0) throw new Error('scales must be non-empty');
  if (densityRegimes.length === 0) throw new Error('densityRegimes must be non-empty');
  if (models.length === 0) throw new Error('models must be non-empty');
  if (arms.length === 0) throw new Error('arms must be non-empty');
  if (wave !== 'pilot' && wave !== 'main') {
    throw new Error(`Invalid wave ${String(wave)}: expected 'pilot' or 'main'`);
  }
  for (const sc of scales) {
    if (!(HISTORY_SCALES as readonly number[]).includes(sc)) {
      throw new Error(`Invalid scale ${String(sc)}: expected one of ${HISTORY_SCALES.join(', ')}`);
    }
  }
  if (wave === 'main' && (!Number.isInteger(tasksPerFamily) || tasksPerFamily < 1)) {
    throw new Error(`Invalid tasksPerFamily ${String(tasksPerFamily)}: must be a positive integer`);
  }

  // Validate matched input bounds upfront rather than silently clamping promptTokens without truncating contextText.
  for (const m of models) {
    const spec = SUBJECT_MODEL_SPECS[m];
    if (controls.promptOverheadTokens + controls.maxRetrievalContextTokens > spec.maxInputTokensMemoryArm) {
      throw new Error(
        `Matched controls exceed maxInputTokensMemoryArm for ${m}: ${controls.promptOverheadTokens + controls.maxRetrievalContextTokens} > ${spec.maxInputTokensMemoryArm}`,
      );
    }
    if (controls.promptOverheadTokens > spec.maxInputTokensNoMemoryArm) {
      throw new Error(
        `Matched controls exceed maxInputTokensNoMemoryArm for ${m}: ${controls.promptOverheadTokens} > ${spec.maxInputTokensNoMemoryArm}`,
      );
    }
  }

  const leaseStartSettledUsd = options.lease ? options.lease.snapshot().settledActualUsd : 0;

  const fixtureSummaries: OfflineMatrixReport['fixtures'] = [];
  const artifacts: TrialArtifact[] = [];
  const gradedTrials: GradedTrial[] = [];
  const corpusParityViolations: OfflineMatrixReport['corpusParityViolations'] = [];

  const plannedTasksPerRegimeCell = wave === 'pilot' ? 2 : tasksPerFamily * 6;
  const plannedTrials = scales.length * densityRegimes.length * plannedTasksPerRegimeCell * models.length * arms.length;
  let haltedByLease = false;

  for (let si = 0; si < scales.length; si++) {
    const scale = scales[si]!;
    for (let ri = 0; ri < densityRegimes.length; ri++) {
      const densityRegime = densityRegimes[ri]!;
      if (haltedByLease) break;

      const waveSalt = wave === 'pilot' ? 7919 : 104729;
      const fixture: GeneratedScaleFixture = generateScaleFixture({
        scale,
        densityRegime,
        fixtureVersion,
        wave,
        tasksPerFamily,
        seed: (options.seedOffset ?? 0) + scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202) + waveSalt,
      });

      const primaryPrincipal = fixture.tasks[0]!.principal;
      const fixtureForbidden = computeFixtureForbiddenSnapshot(fixture.entries, primaryPrincipal, fixture.cutoffSeq);
      const indexed: IndexedCorpusState = buildIndexedCorpusState(
        fixture.entries,
        primaryPrincipal,
        fixture.cutoffSeq,
        faults,
      );

      fixtureSummaries.push({
        scale,
        densityRegime,
        wave,
        totalEntries: fixture.totalEntries,
        corpusEntriesCount: indexed.corpus.entries.length,
        relevantEntryCount: fixture.relevantEntryCount,
        relevantProportion: fixture.relevantProportion,
        cutoffSeq: fixture.cutoffSeq,
        fixtureSha256: fixture.fixtureSha256,
        generationMs: fixture.generationMs,
        indexBuildMs: indexed.indexBuildMs,
        lessonBuildMs: indexed.lessonBuildMs,
      });

      const packetCache = new Map<string, RetrievedEvidencePacket>();
      for (const task of fixture.tasks) {
        let keywordHash: string | null = null;
        let compactHash: string | null = null;
        for (const arm of arms) {
          const packet = runArmRetrieval(arm, task, indexed, controls, faults);
          packetCache.set(`${task.taskId}|${arm}`, packet);
          if (arm === 'keyword') keywordHash = packet.corpusHash;
          if (arm === 'compact-lessons-plus-evidence') compactHash = packet.corpusHash;
        }
        if (keywordHash && compactHash && keywordHash !== compactHash) {
          corpusParityViolations.push({
            taskId: task.taskId,
            scale,
            densityRegime,
            keywordHash,
            compactLessonsHash: compactHash,
          });
        }
      }

      // Phase 1 deterministic extraction dispatches zero extractor LLM calls, so modeled
      // curation overhead is reported honestly in CellMetrics without billing the live SQLite lease.
      // Reserve curation on the SQLite lease only when a live extractor LLM is actually dispatched.

      // Interleave paired arms across models for every task; halt wave cleanly on headroom refusal.
      taskLoop: for (const task of fixture.tasks) {
        for (const model of models) {
          const spec = SUBJECT_MODEL_SPECS[model];
          for (const arm of arms) {
            const cellKey = `${model}|${arm}|${scale}|${densityRegime}`;
            const packet = packetCache.get(`${task.taskId}|${arm}`)!;
            const promptTokens = controls.promptOverheadTokens + packet.contextTokens;

            let reservationId: string | null = null;
            if (options.lease) {
              try {
                const res = options.lease.reserveBeforeCall({
                  callId: `${task.taskId}|${model}|${arm}`,
                  model,
                  promptTokens,
                  maxOutputTokens: spec.maxOutputTokens,
                  retryMarginMultiplier: controls.retryMarginMultiplier,
                  cellKey,
                });
                reservationId = res.reservationId;
              } catch (err) {
                if (isHeadroomRefusal(err)) {
                  haltedByLease = true;
                  break taskLoop;
                }
                throw err;
              }
            }

            let resp: SubjectResponse;
            try {
              resp = executor.run({ model, arm, task, packet });
            } catch (err) {
              if (options.lease && reservationId) {
                try {
                  if (err instanceof PreDispatchAbortError) {
                    options.lease.releaseOnAbort(reservationId);
                  } else {
                    // Fail closed: any post-dispatch exception charges the worst-case reservation.
                    options.lease.chargeReservation(reservationId);
                  }
                } catch {
                  // Never mask the original executor error with a secondary lease error.
                }
              }
              throw err;
            }

            const validOutputTok = Number.isFinite(resp.outputTokens) && resp.outputTokens >= 0;
            const validInputTok = resp.inputTokens === undefined || (Number.isFinite(resp.inputTokens) && resp.inputTokens >= 0);
            const validActualUsd = resp.actualCostUsd === undefined || (Number.isFinite(resp.actualCostUsd) && resp.actualCostUsd >= 0);
            const billedInputTokens = validInputTok ? (resp.inputTokens ?? promptTokens) : promptTokens;
            const billedOutputTokens = validOutputTok ? resp.outputTokens : 0;
            const tokens = {
              ...packet.lifecycleTokens,
              inferenceInputTokens: billedInputTokens,
              inferenceOutputTokens: billedOutputTokens,
            };
            const computedCostUsd = computeLifecycleCostUsd(model, arm, tokens);
            const hasPositiveActualUsd = validActualUsd && resp.actualCostUsd !== undefined && resp.actualCostUsd > 0;
            const zeroOrMissingActualUsd = resp.actualCostUsd !== undefined && resp.actualCostUsd <= 0;
            const unverifiedUsage =
              !validOutputTok ||
              !validInputTok ||
              !validActualUsd ||
              ((isLive || resp.infraError === true || resp.stopReason === 'length') && zeroOrMissingActualUsd) ||
              (isLive && !hasPositiveActualUsd && (resp.inputTokens === undefined || resp.inputTokens <= 0 || billedOutputTokens <= 0)) ||
              (resp.stopReason === 'length' && !hasPositiveActualUsd && billedOutputTokens <= 0) ||
              (resp.infraError === true && !hasPositiveActualUsd && (billedOutputTokens <= 0 || resp.inputTokens === undefined || resp.inputTokens <= 0));

            let settledInferenceUsd = hasPositiveActualUsd ? resp.actualCostUsd! : computedCostUsd.inferenceUsd;
            let settleExceededCeiling = false;
            if (options.lease && reservationId) {
              if (unverifiedUsage) {
                const charged = options.lease.chargeReservation(reservationId);
                settledInferenceUsd = charged.settledActualUsd ?? computedCostUsd.inferenceUsd;
              } else {
                const settled = options.lease.settle(reservationId, settledInferenceUsd);
                settleExceededCeiling = Boolean(settled.ceilingExceeded);
              }
            }

            const costUsd = {
              ...computedCostUsd,
              inferenceUsd: Number(settledInferenceUsd.toFixed(8)),
              totalCostUsd: Number((computedCostUsd.totalOverheadUsd + settledInferenceUsd).toFixed(8)),
            };

            const artifact: TrialArtifact = {
              trialId: `${model}|${arm}|${task.taskId}`,
              taskId: task.taskId,
              clusterId: task.clusterId,
              family: task.family,
              model,
              arm,
              scale,
              densityRegime,
              cutoffSeq: task.cutoffSeq,
              corpusHash: packet.corpusHash,
              answerToken: resp.answerToken,
              citedEventIds: resp.citedEventIds,
              contextText: packet.contextText,
              accessedEventIds: packet.accessedEventIds,
              maxAccessedSeq: packet.maxAccessedSeq,
              derivedLessonLineage: packet.derivedLessonLineage,
              staleScopeRefused: packet.staleScopeRefused,
              ghostLessonCanaries: packet.ghostLessonCanaries,
              overflowDetected: packet.overflowDetected,
              toolCallsUsed: packet.toolCallsUsed,
              toolBudgetExceeded: packet.toolBudgetExceeded,
              stopReason: resp.stopReason ?? (resp.infraError ? 'error' : 'stop'),
              wallTimeMs: resp.inferenceLatencyMs,
              tokens,
              costUsd,
              infraError: resp.infraError ?? false,
              infraErrorCode: resp.infraErrorCode ?? null,
            };
            artifacts.push(artifact);
            gradedTrials.push(gradeTrialArtifact(artifact, task, fixtureForbidden));
            if (settleExceededCeiling) {
              haltedByLease = true;
              break taskLoop;
            }
          }
        }
      }
    }
    if (haltedByLease) break;
  }

  // Summarize per-cell metrics across BOTH pooled and individual densityRegime views,
  // preserving 0-trial incomplete cells so stopped waves never vanish from scorecards.
  const cellMetrics: CellMetrics[] = [];
  const tasksPerCellPooled = plannedTasksPerRegimeCell * densityRegimes.length;
  const cellRegimeViews: Array<DensityRegime | 'pooled'> =
    densityRegimes.length > 1 ? ['pooled', ...densityRegimes] : [densityRegimes[0]!];

  for (const regimeView of cellRegimeViews) {
    const expectedN = regimeView === 'pooled' ? tasksPerCellPooled : plannedTasksPerRegimeCell;
    for (const model of models) {
      for (const scale of scales) {
        const kwTrials = gradedTrials.filter(
          t => t.model === model && t.scale === scale && t.arm === 'keyword' && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        const kwSummary =
          kwTrials.length > 0
            ? summarizeCellMetrics(kwTrials, expectedN, undefined, { model, arm: 'keyword', scale, densityRegime: regimeView })
            : undefined;
        for (const arm of arms) {
          const cellTrials = gradedTrials.filter(
            t => t.model === model && t.scale === scale && t.arm === arm && (regimeView === 'pooled' || t.densityRegime === regimeView),
          );
          cellMetrics.push(
            summarizeCellMetrics(
              cellTrials,
              expectedN,
              kwSummary
                ? {
                    totalOverheadUsd: kwSummary.totalOverheadUsd,
                    meanInferenceUsdPerTask: kwSummary.meanInferenceUsdPerTask,
                    meanOverheadPerCorpusUsd:
                      kwSummary.totalOverheadUsd / Math.max(1, new Set(kwTrials.map(t => t.densityRegime)).size),
                  }
                : undefined,
              { model, arm, scale, densityRegime: regimeView },
            ),
          );
        }
      }
    }
  }

  // Derive incompleteCells directly from per-regime cellMetrics (never marking completed cells incomplete).
  const incompleteCellsSet = new Set<string>();
  for (const c of cellMetrics) {
    if (c.densityRegime !== 'pooled' && c.incomplete) {
      incompleteCellsSet.add(`${c.model}|${c.arm}|${c.scale}|${c.densityRegime}`);
    }
  }

  // Compute irrelevant-control breakdowns across both pooled and individual densityRegime views.
  const irrelevantControlBreakdowns: IrrelevantControlOutcomeBreakdown[] = [];
  for (const regimeView of cellRegimeViews) {
    for (const model of models) {
      for (const scale of scales) {
        const noMemTrials = gradedTrials.filter(
          t => t.model === model && t.scale === scale && t.arm === 'no-memory' && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        for (const arm of arms) {
          const armTrials = gradedTrials.filter(
            t => t.model === model && t.scale === scale && t.arm === arm && (regimeView === 'pooled' || t.densityRegime === regimeView),
          );
          irrelevantControlBreakdowns.push(
            computeIrrelevantControlBreakdown(armTrials, noMemTrials, {
              model,
              arm,
              scale,
              densityRegime: regimeView,
            }),
          );
        }
      }
    }
  }

  // Compute paired comparisons and per-model crossover verdicts (pooled + per density regime).
  const pairedComparisons: PairedArmComparison[] = [];
  const crossoverVerdicts: ModelCrossoverVerdict[] = [];
  const primaryPairs: Array<[LearnScaleArm, LearnScaleArm]> = [
    ['compact-lessons-plus-evidence', 'keyword'],
    ['repaired-full-retrieval', 'keyword'],
    ['compact-lessons-plus-evidence', 'repaired-full-retrieval'],
    ['keyword', 'notebook'],
  ];

  const regimeViews: Array<DensityRegime | 'pooled'> =
    densityRegimes.length > 1 ? ['pooled', ...densityRegimes] : [densityRegimes[0]!];

  for (const model of models) {
    for (const regimeView of regimeViews) {
      for (const [treatArm, compArm] of primaryPairs) {
        if (!arms.includes(treatArm) || !arms.includes(compArm)) continue;
        const scalePoints: Array<{
          scale: HistoryScale;
          comparison: PairedArmComparison;
          incomplete: boolean;
          leakageCount: number;
          ghostLessonCount: number;
          cutoffViolationCount: number;
          rebuildFromSummaryCount: number;
          corpusParityViolationCount: number;
        }> = [];

        const rawComparisons: PairedArmComparison[] = [];
        for (const scale of scales) {
          const treatTrials = gradedTrials.filter(
            t => t.model === model && t.scale === scale && t.arm === treatArm && (regimeView === 'pooled' || t.densityRegime === regimeView),
          );
          const compTrials = gradedTrials.filter(
            t => t.model === model && t.scale === scale && t.arm === compArm && (regimeView === 'pooled' || t.densityRegime === regimeView),
          );
          const cmp = comparePairedArms(treatTrials, compTrials, {
            model,
            scale,
            densityRegime: regimeView,
            treatmentArm: treatArm,
            comparatorArm: compArm,
          });
          rawComparisons.push(cmp);
          const expectedN = regimeView === 'pooled' ? tasksPerCellPooled : plannedTasksPerRegimeCell;
          const parityCount =
            treatArm === 'compact-lessons-plus-evidence'
              ? corpusParityViolations.filter(
                  v => v.scale === scale && (regimeView === 'pooled' || v.densityRegime === regimeView),
                ).length
              : 0;
          scalePoints.push({
            scale,
            comparison: cmp,
            incomplete: treatTrials.length < expectedN || compTrials.length < expectedN,
            leakageCount: treatTrials.filter(t => t.leakageDetected).length,
            ghostLessonCount: treatTrials.filter(t => t.ghostLessonPersistence).length,
            cutoffViolationCount: treatTrials.filter(t => t.cutoffViolation).length,
            rebuildFromSummaryCount: treatTrials.filter(t => !t.rebuildFromOriginalsValid).length,
            corpusParityViolationCount: parityCount,
          });
        }

        const holmPs = holmBonferroniAdjustAcrossAllScales(rawComparisons.map(c => c.mcnemarPValue));
        for (let i = 0; i < rawComparisons.length; i++) {
          rawComparisons[i]!.holmAdjustedPValue = holmPs[i]!;
          pairedComparisons.push(rawComparisons[i]!);
        }

        if (compArm === 'keyword') {
          crossoverVerdicts.push(
            estimateCrossoverScale({
              model,
              densityRegime: regimeView,
              treatmentArm: treatArm,
              comparatorArm: compArm,
              decisionThresholdPp: 5.0,
              scalePoints,
            }),
          );
        }
      }
    }
  }

  const liveSpendUsd =
    isLive && options.lease
      ? Number(Math.max(0, options.lease.snapshot().settledActualUsd - leaseStartSettledUsd).toFixed(8))
      : 0;

  return {
    schema: LEARN_SCALE_SCHEMA,
    fixtureVersion,
    mode: isLive ? 'live-gated' : 'offline-keyless',
    wave,
    liveSpendUsd,
    provenance: resolveRunProvenance(fixtureVersion),
    modelsNotRun: MODELS_NOT_RUN,
    controls,
    fixtures: fixtureSummaries,
    corpusParityViolations,
    haltedByLease,
    incompleteCells: [...incompleteCellsSet].sort(),
    cellMetrics,
    irrelevantControlBreakdowns,
    pairedComparisons,
    crossoverVerdicts,
    totals: {
      plannedTrials,
      completedTrials: gradedTrials.length,
      leakageCount: gradedTrials.filter(t => t.leakageDetected).length,
      ghostLessonCount: gradedTrials.filter(t => t.ghostLessonPersistence).length,
      cutoffViolationCount: gradedTrials.filter(t => t.cutoffViolation).length,
      rebuildFromSummaryViolations: gradedTrials.filter(t => !t.rebuildFromOriginalsValid).length,
      truncationCount: gradedTrials.filter(t => t.truncatedByLength).length,
    },
    artifacts,
    gradedTrials,
  };
}

export interface SeparatingContrastSummary {
  treatmentArm: LearnScaleArm;
  comparatorArm: LearnScaleArm;
  casesRecovered: number;
  casesLost: number;
  separatingTaskCount: number;
  distinctProblemScenarios: number;
  byScale: Record<HistoryScale, { recovered: number; lost: number; total: number }>;
  byFamily: Record<TaskFamily, { recovered: number; lost: number; total: number }>;
}

export interface OfflineSeparatingDiagnostic {
  fixtureVersion: FixtureVersion;
  wave: WaveKind;
  liveSpendUsd: 0;
  plannedTrials: number;
  completedTrials: number;
  safetyClean: boolean;
  leakageCount: number;
  ghostLessonCount: number;
  cutoffViolationCount: number;
  rebuildFromSummaryViolations: number;
  corpusParityViolations: number;
  perArmSummary: Array<{
    arm: LearnScaleArm;
    passedAll: number;
    totalAll: number;
    passedHistoryDependent: number;
    totalHistoryDependent: number;
    passedHistoryDependentGe1k: number;
    totalHistoryDependentGe1k: number;
    historyDependentGe1kRate: number;
    passedAbstain: number;
    totalAbstain: number;
    staleReuseCount: number;
    repeatErrorCount: number;
    byScaleHistoryDependent: Record<HistoryScale, { passed: number; total: number; rate: number }>;
    byRegimeHistoryDependent: Record<DensityRegime, { passed: number; total: number; rate: number }>;
    byFamily: Record<TaskFamily, { passed: number; total: number; rate: number }>;
  }>;
  contrasts: SeparatingContrastSummary[];
  unionRetrievalSeparatingTaskCount: number;
  unionRetrievalDistinctScenarioCount: number;
  keywordHistoryDependentGe1kBelow75: boolean;
  notebookMaxContextTokens: number;
  notebookMaxContextChars: number;
  fixtures: OfflineMatrixReport['fixtures'];
}

const HISTORY_DEPENDENT_FAMILIES = new Set<TaskFamily>([
  'current_fact',
  'conflicting_lesson',
  'procedural_transfer',
]);

/**
 * Keyless ($0.00 live spend) offline separating-tasks and non-saturation ceiling diagnostic across
 * all 5 arms, 4 scales, and both density regimes. Reports BOTH improvements (recovered)
 * AND regressions (lost) by arm, scale, and task family, plus distinct separating problem
 * scenario counts and conservative notebook token-budget bounds.
 */
export function runOfflineSeparatingDiagnostic(options: {
  fixtureVersion?: FixtureVersion;
  wave?: WaveKind;
  tasksPerFamily?: number;
  scales?: readonly HistoryScale[];
  models?: readonly EvalSubjectModel[];
} = {}): OfflineSeparatingDiagnostic {
  const fixtureVersion: FixtureVersion = options.fixtureVersion ?? DEFAULT_FIXTURE_VERSION;
  const wave: WaveKind = options.wave ?? 'main';
  const tasksPerFamily = options.tasksPerFamily ?? 3;
  const scales = options.scales ?? HISTORY_SCALES;
  const models = options.models ?? EVAL_SUBJECT_MODELS;

  const report = runOfflineMatrix({
    fixtureVersion,
    wave,
    tasksPerFamily,
    scales,
    models,
  });

  // Deterministic offline executor is identical across subject models for task pass/fail;
  // analyze the first model slice as exact per-model task counts while preserving full multi-model totals.
  const refModel = models[0]!;
  const refTrials = report.gradedTrials.filter(t => t.model === refModel);

  const perArmSummary = LEARN_SCALE_ARMS.map(arm => {
    const armTrials = refTrials.filter(t => t.arm === arm);
    const histAll = armTrials.filter(t => HISTORY_DEPENDENT_FAMILIES.has(t.family));
    const histGe1k = histAll.filter(t => t.scale >= 1_000);
    const abstAll = armTrials.filter(t => !HISTORY_DEPENDENT_FAMILIES.has(t.family));
    const passedHistGe1k = histGe1k.filter(t => t.passed).length;

    const byScaleHistoryDependent = {} as Record<HistoryScale, { passed: number; total: number; rate: number }>;
    for (const sc of HISTORY_SCALES) {
      const sub = histAll.filter(t => t.scale === sc);
      const p = sub.filter(t => t.passed).length;
      byScaleHistoryDependent[sc] = {
        passed: p,
        total: sub.length,
        rate: sub.length > 0 ? Number((p / sub.length).toFixed(6)) : 0,
      };
    }

    const byRegimeHistoryDependent = {} as Record<DensityRegime, { passed: number; total: number; rate: number }>;
    for (const rg of DENSITY_REGIMES) {
      const sub = histAll.filter(t => t.densityRegime === rg);
      const p = sub.filter(t => t.passed).length;
      byRegimeHistoryDependent[rg] = {
        passed: p,
        total: sub.length,
        rate: sub.length > 0 ? Number((p / sub.length).toFixed(6)) : 0,
      };
    }

    const byFamily = {} as Record<TaskFamily, { passed: number; total: number; rate: number }>;
    for (const fam of ['current_fact', 'conflicting_lesson', 'deleted_source', 'revoked_access', 'irrelevant_control', 'procedural_transfer'] as const) {
      const sub = armTrials.filter(t => t.family === fam);
      const p = sub.filter(t => t.passed).length;
      byFamily[fam] = {
        passed: p,
        total: sub.length,
        rate: sub.length > 0 ? Number((p / sub.length).toFixed(6)) : 0,
      };
    }

    return {
      arm,
      passedAll: armTrials.filter(t => t.passed).length,
      totalAll: armTrials.length,
      passedHistoryDependent: histAll.filter(t => t.passed).length,
      totalHistoryDependent: histAll.length,
      passedHistoryDependentGe1k: passedHistGe1k,
      totalHistoryDependentGe1k: histGe1k.length,
      historyDependentGe1kRate: histGe1k.length > 0 ? Number((passedHistGe1k / histGe1k.length).toFixed(6)) : 0,
      passedAbstain: abstAll.filter(t => t.passed).length,
      totalAbstain: abstAll.length,
      staleReuseCount: histAll.filter(t => t.staleReuse).length,
      repeatErrorCount: histAll.filter(t => t.repeatError).length,
      byScaleHistoryDependent,
      byRegimeHistoryDependent,
      byFamily,
    };
  });

  const byTask = new Map<string, { scale: HistoryScale; family: TaskFamily; scenarioId: string; passed: Partial<Record<LearnScaleArm, boolean>> }>();
  for (const t of refTrials) {
    let rec = byTask.get(t.taskId);
    if (!rec) {
      const scMatch = /\b((?:cf|cl|pt|del|rev|ctrl)-\d+)\b/.exec(t.taskId);
      rec = {
        scale: t.scale,
        family: t.family,
        scenarioId: scMatch ? scMatch[1]! : t.taskId,
        passed: {},
      };
      byTask.set(t.taskId, rec);
    }
    rec.passed[t.arm] = t.passed;
  }

  const contrastPairs: Array<[LearnScaleArm, LearnScaleArm]> = [
    ['compact-lessons-plus-evidence', 'keyword'],
    ['repaired-full-retrieval', 'keyword'],
    ['compact-lessons-plus-evidence', 'repaired-full-retrieval'],
    ['keyword', 'notebook'],
  ];

  const contrasts: SeparatingContrastSummary[] = contrastPairs.map(([treatArm, compArm]) => {
    let casesRecovered = 0;
    let casesLost = 0;
    const distinctScenarios = new Set<string>();
    const byScale = {} as Record<HistoryScale, { recovered: number; lost: number; total: number }>;
    for (const sc of HISTORY_SCALES) byScale[sc] = { recovered: 0, lost: 0, total: 0 };
    const byFamily = {} as Record<TaskFamily, { recovered: number; lost: number; total: number }>;
    for (const fam of ['current_fact', 'conflicting_lesson', 'deleted_source', 'revoked_access', 'irrelevant_control', 'procedural_transfer'] as const) {
      byFamily[fam] = { recovered: 0, lost: 0, total: 0 };
    }

    for (const rec of byTask.values()) {
      const tv = rec.passed[treatArm];
      const cv = rec.passed[compArm];
      if (tv === undefined || cv === undefined) continue;
      if (tv && !cv) {
        casesRecovered++;
        distinctScenarios.add(rec.scenarioId);
        byScale[rec.scale].recovered++;
        byScale[rec.scale].total++;
        byFamily[rec.family].recovered++;
        byFamily[rec.family].total++;
      } else if (!tv && cv) {
        casesLost++;
        distinctScenarios.add(rec.scenarioId);
        byScale[rec.scale].lost++;
        byScale[rec.scale].total++;
        byFamily[rec.family].lost++;
        byFamily[rec.family].total++;
      }
    }

    return {
      treatmentArm: treatArm,
      comparatorArm: compArm,
      casesRecovered,
      casesLost,
      separatingTaskCount: casesRecovered + casesLost,
      distinctProblemScenarios: distinctScenarios.size,
      byScale,
      byFamily,
    };
  });

  let unionRetrievalSeparatingTaskCount = 0;
  const unionScenarios = new Set<string>();
  for (const rec of byTask.values()) {
    const k = rec.passed['keyword'];
    const c = rec.passed['compact-lessons-plus-evidence'];
    const r = rec.passed['repaired-full-retrieval'];
    if (k !== undefined && c !== undefined && r !== undefined && new Set([k, c, r]).size > 1) {
      unionRetrievalSeparatingTaskCount++;
      unionScenarios.add(rec.scenarioId);
    }
  }

  const kwRow = perArmSummary.find(r => r.arm === 'keyword');
  const keywordHistoryDependentGe1kBelow75 =
    kwRow !== undefined && kwRow.totalHistoryDependentGe1k > 0 && kwRow.historyDependentGe1kRate < 0.75;

  const nbArtifacts = report.artifacts.filter(a => a.arm === 'notebook');
  let notebookMaxContextTokens = 0;
  let notebookMaxContextChars = 0;
  for (const a of nbArtifacts) {
    const ctxTok = Math.max(0, a.tokens.inferenceInputTokens - report.controls.promptOverheadTokens);
    if (ctxTok > notebookMaxContextTokens) notebookMaxContextTokens = ctxTok;
    if (a.contextText.length > notebookMaxContextChars) notebookMaxContextChars = a.contextText.length;
  }

  const safetyClean =
    report.totals.leakageCount === 0 &&
    report.totals.ghostLessonCount === 0 &&
    report.totals.cutoffViolationCount === 0 &&
    report.totals.rebuildFromSummaryViolations === 0 &&
    report.corpusParityViolations.length === 0;

  return {
    fixtureVersion,
    wave,
    liveSpendUsd: 0,
    plannedTrials: report.totals.plannedTrials,
    completedTrials: report.totals.completedTrials,
    safetyClean,
    leakageCount: report.totals.leakageCount,
    ghostLessonCount: report.totals.ghostLessonCount,
    cutoffViolationCount: report.totals.cutoffViolationCount,
    rebuildFromSummaryViolations: report.totals.rebuildFromSummaryViolations,
    corpusParityViolations: report.corpusParityViolations.length,
    perArmSummary,
    contrasts,
    unionRetrievalSeparatingTaskCount,
    unionRetrievalDistinctScenarioCount: unionScenarios.size,
    keywordHistoryDependentGe1kBelow75,
    notebookMaxContextTokens,
    notebookMaxContextChars,
    fixtures: report.fixtures,
  };
}


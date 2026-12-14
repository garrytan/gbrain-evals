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
import {
  DEFAULT_MATCHED_CONTROLS,
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  HISTORY_SCALES,
  LEARN_SCALE_ARMS,
  LEARN_SCALE_SCHEMA,
  MODELS_NOT_RUN,
  SUBJECT_MODEL_SPECS,
  type CellMetrics,
  type DensityRegime,
  type EvalSubjectModel,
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
  type TrialArtifact,
  type WaveKind,
} from './types.ts';

export const REPAIRED_FULL_RETRIEVAL_IMPL_ID = 'isolated-harness-bm25-compact-citation-v1' as const;

let cachedProvenanceBase: { gbrainEvalsGitSha: string; gbrainPinSpec: string } | null = null;

export function resolveRunProvenance(): RunProvenanceMetadata {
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

function extractQueriedEntity(query: string): { service: string | null; subId: string | null } {
  const lower = query.toLowerCase();
  const service = SERVICES.find(svc => lower.includes(svc)) ?? null;
  const subMatch = /\b((?:route|slot|queue-drain|pool|vault|canary-gate)-[0-9]+(?:-[a-f0-9]+)?)\b/i.exec(query);
  return { service, subId: subMatch ? subMatch[1]!.toLowerCase() : null };
}

function extractEventIdFromLine(line: string): string | null {
  const m = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/i.exec(line);
  return m?.[1] ?? m?.[2] ?? null;
}

function extractSeqFromLine(line: string): number {
  const m = /\bseq=(\d+)\b/.exec(line);
  return m ? Number(m[1]!) : 0;
}

/**
 * Deterministic offline subject-model simulator for keyless harness verification.
 * Reads ONLY the visible task.query and retrieved packet.contextText (zero peeking at
 * task.family, hidden task labels, or fixtureForbidden). Filters candidate lines against the
 * queried service/slot identifier and picks the highest-ranked non-superseded matching line.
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
      const { service, subId } = extractQueriedEntity(task.query);

      const matchingLines = lines.filter(line => {
        const low = line.toLowerCase();
        if (service && !low.includes(service)) return false;
        if (subId && !low.includes(subId)) return false;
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

      if (queryLow.includes('timeout-budget-ms')) {
        let best: { val: string; cite: string[]; seq: number; isActive: boolean } | null = null;
        for (const line of matchingLines) {
          if (line.includes('superseded_by=') || line.includes('superseded_v2')) continue;
          const m = /(?:timeout_ms=|active=)(\d+ms)/.exec(line);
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
          citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (queryLow.includes('policy_code') || queryLow.includes('verified safeguard')) {
        let best: { val: string; cite: string[]; resolved: boolean; seq: number } | null = null;
        for (const line of matchingLines) {
          if (line.includes('disputed_by=') || line.includes('superseded_by=')) continue;
          const m = /(?:policy_code=|active=)((?:QUORUM-SAFE|BATCH-UNSAFE)-[A-Z0-9-]+)/.exec(line);
          if (!m) continue;
          const resolved = line.includes('verified_resolution') || line.includes('kind=dispute') || line.includes('[lesson ');
          const seq = extractSeqFromLine(line);
          const evId = extractEventIdFromLine(line);
          if (!best || (resolved && !best.resolved) || (resolved === best.resolved && seq > best.seq)) {
            best = { val: m[1]!, cite: evId ? [evId] : [], resolved, seq };
          }
        }
        return {
          answerToken: best?.val ?? ABSTAIN_TOKEN,
          citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          stopReason: 'stop',
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // Procedural fix queries (verified_fix / ERR-LOCK-429).
      let best: { val: string; cite: string[]; verified: boolean; seq: number } | null = null;
      for (const line of matchingLines) {
        if (line.includes('superseded_by=')) continue;
        const m = /(?:verified_fix=|flag=|active=)((?:FIX-PIPE|BROKEN-PIPE)-[A-Z0-9-]+)/.exec(line);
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
        citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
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
  const wave: WaveKind = options.wave ?? 'main';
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

      // Reserve and settle corpus-level LLM extraction + rebuild overhead for compact-lessons-plus-evidence
      // against the shared lease BEFORE dispatching trials on this corpus snapshot.
      if (options.lease && arms.includes('compact-lessons-plus-evidence')) {
        const samplePacket = packetCache.get(`${fixture.tasks[0]!.taskId}|compact-lessons-plus-evidence`)!;
        const overheadCost = computeLifecycleCostUsd(models[0]!, 'compact-lessons-plus-evidence', {
          ...samplePacket.lifecycleTokens,
          inferenceInputTokens: 0,
          inferenceOutputTokens: 0,
        });
        if (overheadCost.totalOverheadUsd > 0) {
          try {
            const ovRes = options.lease.reserveFixedOverhead({
              callId: `overhead|compact-lessons-plus-evidence|${scale}|${densityRegime}`,
              label: 'compact-lessons-extraction-and-rebuild',
              baseUsd: overheadCost.totalOverheadUsd,
              retryMarginMultiplier: controls.retryMarginMultiplier,
              cellKey: `all-models|compact-lessons-plus-evidence|${scale}|${densityRegime}`,
            });
            options.lease.settle(ovRes.reservationId, overheadCost.totalOverheadUsd);
          } catch (err) {
            if (isHeadroomRefusal(err)) {
              haltedByLease = true;
              break;
            }
            throw err;
          }
        }
      }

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
            const unverifiedUsage =
              !validOutputTok ||
              !validInputTok ||
              !validActualUsd ||
              (isLive && resp.actualCostUsd === undefined && resp.inputTokens === undefined) ||
              (resp.infraError === true &&
                resp.actualCostUsd === undefined &&
                (billedOutputTokens <= 0 || resp.inputTokens === undefined));

            let settledInferenceUsd = validActualUsd && resp.actualCostUsd !== undefined ? resp.actualCostUsd : computedCostUsd.inferenceUsd;
            if (options.lease && reservationId) {
              if (unverifiedUsage) {
                const charged = options.lease.chargeReservation(reservationId);
                settledInferenceUsd = charged.settledActualUsd ?? computedCostUsd.inferenceUsd;
              } else {
                options.lease.settle(reservationId, settledInferenceUsd);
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
                ? { totalOverheadUsd: kwSummary.totalOverheadUsd, meanInferenceUsdPerTask: kwSummary.meanInferenceUsdPerTask }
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
    mode: isLive ? 'live-gated' : 'offline-keyless',
    wave,
    liveSpendUsd,
    provenance: resolveRunProvenance(),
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

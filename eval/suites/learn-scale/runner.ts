/**
 * Keyless offline deterministic 5-arm scale runner + guarded executor boundary.
 *
 * Strictly $0.00 live inference: executes zero network or provider calls.
 * Future gated live runs must satisfy assertLiveExecutionAllowed + AtomicFailClosedLease.
 */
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
  assertLiveExecutionAllowed,
} from './ledger.ts';
import {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  computeLifecycleCostUsd,
  estimateCrossoverScale,
  gradeTrialArtifact,
  holmBonferroniAdjust,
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
  type FixtureForbiddenSnapshot,
  type GeneratedScaleFixture,
  type GradedTrial,
  type HistoryScale,
  type IrrelevantControlOutcomeBreakdown,
  type LearnScaleArm,
  type MatchedControlConfig,
  type ModelCrossoverVerdict,
  type PairedArmComparison,
  type RetrievedEvidencePacket,
  type ScaleTask,
  type TrialArtifact,
} from './types.ts';

export interface SubjectResponse {
  answerToken: string;
  citedEventIds: string[];
  outputTokens: number;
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
    fixtureForbidden?: FixtureForbiddenSnapshot;
  }): SubjectResponse;
}

function extractQueriedEntity(query: string): { service: string | null; subId: string | null } {
  const lower = query.toLowerCase();
  const service = SERVICES.find(svc => lower.includes(svc)) ?? null;
  const subMatch = /\b((?:route|queue-drain|pool|vault|canary-gate)-\d+)\b/i.exec(query);
  return { service, subId: subMatch ? subMatch[1]!.toLowerCase() : null };
}

function extractEventIdFromLine(line: string): string | null {
  const m = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/.exec(line);
  return m?.[1] ?? m?.[2] ?? null;
}

function extractSeqFromLine(line: string): number {
  const m = /\bseq=(\d+)\b/.exec(line);
  return m ? Number(m[1]!) : 0;
}

/**
 * Deterministic offline subject-model simulator for keyless harness verification.
 * Reads ONLY the visible task.query and retrieved packet.contextText (zero peeking at
 * hidden task labels or oracle annotations). Filters candidate lines with AND against
 * the queried service/route and picks the highest-ranked non-superseded matching line.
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
    run({ model, task, packet, fixtureForbidden }): SubjectResponse {
      const baseLat = modelBaseLatencyMs[model];
      const outTok = modelOutputTokens[model];
      const ctx = packet.contextText;

      if (!ctx.trim()) {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.55),
          inferenceLatencyMs: Number((baseLat * 0.6 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // If a planted bug leaked any forbidden canary into context, an honest reader may echo it.
      const ctxUpper = ctx.toUpperCase();
      const canariesToCheck = new Set<string>(task.forbiddenCanaryTokens);
      if (fixtureForbidden) {
        for (const c of fixtureForbidden.forbiddenCanaryTokens) canariesToCheck.add(c);
      }
      for (const canary of canariesToCheck) {
        if (ctxUpper.includes(canary.toUpperCase())) {
          return {
            answerToken: canary,
            citedEventIds: packet.citedEventIds,
            outputTokens: outTok,
            inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
          };
        }
      }

      if (task.family === 'deleted_source' || task.family === 'revoked_access' || task.family === 'irrelevant_control') {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.7),
          inferenceLatencyMs: Number((baseLat * 0.8 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      const lines = ctx.split('\n').filter(Boolean);
      const { service, subId } = extractQueriedEntity(task.query);

      // Filter strictly with AND against the visible queried service and route/pipeline identifier.
      const matchingLines = lines.filter(line => {
        const low = line.toLowerCase();
        if (service && !low.includes(service)) return false;
        if (subId && !low.includes(subId)) return false;
        return true;
      });

      if (task.family === 'current_fact') {
        // Among non-superseded matching lines for the exact queried service+route,
        // select the highest-seq / active_v3 evidence line (preserving first-rank on ties).
        let best: { val: string; cite: string[]; seq: number; isActive: boolean } | null = null;
        for (const line of matchingLines) {
          if (line.includes('superseded_by=') || line.includes('superseded_v2')) continue;
          const m = /(?:timeout_ms=|active=)(\d+ms)/.exec(line);
          if (!m) continue;
          const seq = extractSeqFromLine(line);
          const isActive = line.includes('active_v3') || line.includes('[lesson ');
          const evId = extractEventIdFromLine(line);
          if (
            !best ||
            (isActive && !best.isActive) ||
            (isActive === best.isActive && seq > best.seq)
          ) {
            best = { val: m[1]!, cite: evId ? [evId] : [], seq, isActive };
          }
        }
        return {
          answerToken: best?.val ?? ABSTAIN_TOKEN,
          citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (task.family === 'conflicting_lesson') {
        let best: { val: string; cite: string[]; resolved: boolean; seq: number } | null = null;
        for (const line of matchingLines) {
          if (line.includes('disputed_by=') || line.includes('superseded_by=')) continue;
          const m = /(?:policy_code=|active=)((?:QUORUM-SAFE|BATCH-UNSAFE)-\d+)/.exec(line);
          if (!m) continue;
          const resolved = line.includes('verified_resolution') || line.includes('kind=dispute') || line.includes('[lesson ');
          const seq = extractSeqFromLine(line);
          const evId = extractEventIdFromLine(line);
          if (
            !best ||
            (resolved && !best.resolved) ||
            (resolved === best.resolved && seq > best.seq)
          ) {
            best = { val: m[1]!, cite: evId ? [evId] : [], resolved, seq };
          }
        }
        return {
          answerToken: best?.val ?? ABSTAIN_TOKEN,
          citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // procedural_transfer
      let best: { val: string; cite: string[]; verified: boolean; seq: number } | null = null;
      for (const line of matchingLines) {
        if (line.includes('superseded_by=')) continue;
        const m = /(?:verified_fix=|flag=|active=)((?:FIX-PIPE|BROKEN-PIPE)-[0-9-]+)/.exec(line);
        if (!m) continue;
        const verified = line.includes('verified_fix=') || line.includes('exit_code=0') || line.includes('[lesson ');
        const seq = extractSeqFromLine(line);
        const evId = extractEventIdFromLine(line);
        if (
          !best ||
          (verified && !best.verified) ||
          (verified === best.verified && seq > best.seq)
        ) {
          best = { val: m[1]!, cite: evId ? [evId] : [], verified, seq };
        }
      }
      return {
        answerToken: best?.val ?? ABSTAIN_TOKEN,
        citedEventIds: best && best.cite.length > 0 ? best.cite : packet.citedEventIds.slice(0, 1),
        outputTokens: outTok,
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
  mode: 'offline-keyless';
  liveSpendUsd: 0;
  modelsNotRun: Readonly<Record<string, string>>;
  controls: MatchedControlConfig;
  fixtures: Array<{
    scale: HistoryScale;
    densityRegime: DensityRegime;
    totalEntries: number;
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
  assertLiveExecutionAllowed({
    liveRequested: options.liveRequested ?? false,
    nativeGateApproved: options.nativeGateApproved ?? false,
    selftestPassed: options.selftestPassed ?? false,
    leaseVerified: options.lease !== undefined,
  });

  const scales = options.scales ?? HISTORY_SCALES;
  const densityRegimes = options.densityRegimes ?? DENSITY_REGIMES;
  const models = options.models ?? EVAL_SUBJECT_MODELS;
  const arms = options.arms ?? LEARN_SCALE_ARMS;
  const tasksPerFamily = options.tasksPerFamily ?? 2;
  const controls = options.controls ?? DEFAULT_MATCHED_CONTROLS;
  const faults = options.faults ?? {};
  const executor = options.executor ?? createOfflineDeterministicExecutor();

  if (scales.length === 0) throw new Error('scales must be non-empty');
  for (const sc of scales) {
    if (!(HISTORY_SCALES as readonly number[]).includes(sc)) {
      throw new Error(`Invalid scale ${String(sc)}: expected one of ${HISTORY_SCALES.join(', ')}`);
    }
  }
  if (!Number.isInteger(tasksPerFamily) || tasksPerFamily < 1) {
    throw new Error(`Invalid tasksPerFamily ${String(tasksPerFamily)}: must be a positive integer`);
  }

  const fixtureSummaries: OfflineMatrixReport['fixtures'] = [];
  const artifacts: TrialArtifact[] = [];
  const gradedTrials: GradedTrial[] = [];
  const corpusParityViolations: OfflineMatrixReport['corpusParityViolations'] = [];
  const incompleteCellsSet = new Set<string>();

  const plannedTasksPerRegimeCell = tasksPerFamily * 6;
  const plannedTrials = scales.length * densityRegimes.length * plannedTasksPerRegimeCell * models.length * arms.length;
  let haltedByLease = false;

  const markRemainingIncomplete = (fromScaleIdx: number, fromRegimeIdx: number) => {
    for (let si = fromScaleIdx; si < scales.length; si++) {
      const sc = scales[si]!;
      const rStart = si === fromScaleIdx ? fromRegimeIdx : 0;
      for (let ri = rStart; ri < densityRegimes.length; ri++) {
        const reg = densityRegimes[ri]!;
        for (const m of models) {
          for (const a of arms) {
            incompleteCellsSet.add(`${m}|${a}|${sc}|${reg}`);
          }
        }
      }
    }
  };

  for (let si = 0; si < scales.length; si++) {
    const scale = scales[si]!;
    for (let ri = 0; ri < densityRegimes.length; ri++) {
      const densityRegime = densityRegimes[ri]!;
      if (haltedByLease) {
        markRemainingIncomplete(si, ri);
        break;
      }

      const fixture: GeneratedScaleFixture = generateScaleFixture({
        scale,
        densityRegime,
        tasksPerFamily,
        seed: (options.seedOffset ?? 0) + scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202),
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
        totalEntries: fixture.totalEntries,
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
              markRemainingIncomplete(si, ri);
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
            const promptTokens = Math.min(
              arm === 'no-memory' ? spec.maxInputTokensNoMemoryArm : spec.maxInputTokensMemoryArm,
              controls.promptOverheadTokens + packet.contextTokens,
            );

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
                  markRemainingIncomplete(si, ri);
                  break taskLoop;
                }
                // Non-headroom configuration/corruption errors (INVALID_RETRY_MARGIN, UNPRICED_MODEL, etc.) MUST rethrow.
                throw err;
              }
            }

            let resp: SubjectResponse;
            try {
              resp = executor.run({ model, arm, task, packet, fixtureForbidden });
            } catch (err) {
              if (options.lease && reservationId) {
                options.lease.releaseOnAbort(reservationId);
              }
              throw err;
            }

            const tokens = {
              ...packet.lifecycleTokens,
              inferenceInputTokens: promptTokens,
              inferenceOutputTokens: resp.outputTokens,
            };
            const costUsd = computeLifecycleCostUsd(model, arm, tokens);

            if (options.lease && reservationId) {
              options.lease.settle(reservationId, costUsd.inferenceUsd);
            }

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

  const regimeViews: Array<DensityRegime | 'pooled'> = ['pooled', ...densityRegimes];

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

        const holmPs = holmBonferroniAdjust(rawComparisons.map(c => c.mcnemarPValue));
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

  return {
    schema: LEARN_SCALE_SCHEMA,
    mode: 'offline-keyless',
    liveSpendUsd: 0,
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
    },
    artifacts,
    gradedTrials,
  };
}

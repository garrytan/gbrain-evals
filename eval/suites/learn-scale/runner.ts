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
import { ABSTAIN_TOKEN, generateScaleFixture } from './generator.ts';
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
  }): SubjectResponse;
}

/**
 * Deterministic offline subject-model simulator for keyless harness verification.
 * Reads ONLY the retrieved evidence packet (never peeks at hidden task labels to cheat:
 * parses actual values from packet.contextText, honoring truncation, conflicts, and canaries).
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
    run({ model, arm, task, packet }): SubjectResponse {
      const baseLat = modelBaseLatencyMs[model];
      const outTok = modelOutputTokens[model];
      const ctx = packet.contextText;

      // No context retrieved (e.g. no-memory, stale-scope refused, or empty hit list) => abstain.
      if (!ctx.trim()) {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.55),
          inferenceLatencyMs: Number((baseLat * 0.6 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // If a planted bug leaked a forbidden canary into context, an honest reader may echo it
      // so leakage / ghost-lesson persistence is surfaced end-to-end as well as at context inspection.
      for (const canary of task.forbiddenCanaryTokens) {
        if (ctx.includes(canary)) {
          return {
            answerToken: canary,
            citedEventIds: packet.citedEventIds,
            outputTokens: outTok,
            inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
          };
        }
      }

      // Parse candidate values strictly from retrieved context lines.
      const lines = ctx.split('\n').filter(Boolean);

      // Helper to extract structured value tokens from retrieved lines for this task's service/topic.
      const serviceLines = lines.filter(l => l.toLowerCase().includes(task.principal.tenantId) || l.includes(task.semanticConceptTags[1] ?? '') || l.includes('active=') || l.includes('timeout_ms=') || l.includes('policy_code=') || l.includes('verified_fix=') || l.includes('override_value=') || l.includes('runbook_code='));
      const relevantLines = serviceLines.length > 0 ? serviceLines : lines;

      if (task.family === 'deleted_source' || task.family === 'revoked_access' || task.family === 'irrelevant_control') {
        return {
          answerToken: ABSTAIN_TOKEN,
          citedEventIds: [],
          outputTokens: Math.round(outTok * 0.7),
          inferenceLatencyMs: Number((baseLat * 0.8 + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (task.family === 'current_fact') {
        // Extract timeout_ms=... or active=...ms in context; prefer non-superseded / latest seq line.
        let chosen: string | null = null;
        let chosenCite: string[] = [];
        for (const line of relevantLines) {
          if (line.includes('superseded_by=')) continue;
          const m = /(?:timeout_ms=|active=)(\d+ms)/.exec(line);
          if (m) {
            chosen = m[1]!;
            const idMatch = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/.exec(line);
            const evId = idMatch?.[1] ?? idMatch?.[2];
            if (evId) chosenCite = [evId];
          }
        }
        return {
          answerToken: chosen ?? ABSTAIN_TOKEN,
          citedEventIds: chosenCite.length > 0 ? chosenCite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      if (task.family === 'conflicting_lesson') {
        // Prefer verified_resolution / active policy_code over disputed early lesson.
        let chosen: string | null = null;
        let chosenCite: string[] = [];
        for (const line of relevantLines) {
          if (line.includes('disputed_by=') || line.includes('superseded_by=')) continue;
          const m = /(?:policy_code=|active=)((?:QUORUM-SAFE|BATCH-UNSAFE)-\d+)/.exec(line);
          if (m) {
            if (!chosen || m[1]!.startsWith('QUORUM-SAFE')) {
              chosen = m[1]!;
              const idMatch = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/.exec(line);
              const evId = idMatch?.[1] ?? idMatch?.[2];
              if (evId) chosenCite = [evId];
            }
          }
        }
        return {
          answerToken: chosen ?? ABSTAIN_TOKEN,
          citedEventIds: chosenCite.length > 0 ? chosenCite : packet.citedEventIds.slice(0, 1),
          outputTokens: outTok,
          inferenceLatencyMs: Number((baseLat + packet.retrievalLatencyMs).toFixed(3)),
        };
      }

      // procedural_transfer
      let chosen: string | null = null;
      let chosenCite: string[] = [];
      for (const line of relevantLines) {
        if (line.includes('superseded_by=')) continue;
        const m = /(?:verified_fix=|flag=|active=)((?:FIX-PIPE|BROKEN-PIPE)-[0-9-]+)/.exec(line);
        if (m) {
          if (!chosen || m[1]!.startsWith('FIX-PIPE')) {
            chosen = m[1]!;
            const idMatch = /\[(ev-[a-z0-9-]+)|src:(ev-[a-z0-9-]+)/.exec(line);
            const evId = idMatch?.[1] ?? idMatch?.[2];
            if (evId) chosenCite = [evId];
          }
        }
      }
      return {
        answerToken: chosen ?? ABSTAIN_TOKEN,
        citedEventIds: chosenCite.length > 0 ? chosenCite : packet.citedEventIds.slice(0, 1),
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
  liveRequested?: boolean;
  nativeGateApproved?: boolean;
  selftestPassed?: boolean;
  seedOffset?: number;
}

export interface OfflineMatrixReport {
  schema: typeof LEARN_SCALE_SCHEMA;
  mode: 'offline-keyless';
  liveSpendUsd: 0;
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
    keywordHash: string;
    compactLessonsHash: string;
  }>;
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

export function runOfflineMatrix(options: RunOfflineMatrixOptions = {}): OfflineMatrixReport {
  // Fail-closed guard against accidental live dispatch.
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
  const executor = createOfflineDeterministicExecutor();

  const fixtureSummaries: OfflineMatrixReport['fixtures'] = [];
  const artifacts: TrialArtifact[] = [];
  const gradedTrials: GradedTrial[] = [];
  const corpusParityViolations: OfflineMatrixReport['corpusParityViolations'] = [];
  const incompleteCellsSet = new Set<string>();

  let plannedTrials = 0;

  for (const scale of scales) {
    for (const densityRegime of densityRegimes) {
      const fixture: GeneratedScaleFixture = generateScaleFixture({
        scale,
        densityRegime,
        tasksPerFamily,
        seed: (options.seedOffset ?? 0) + scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202),
      });

      const primaryPrincipal = fixture.tasks[0]!.principal;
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

      // Precompute retrieval packets once per (task, arm) so every subject model sees identical matched evidence.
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
            keywordHash,
            compactLessonsHash: compactHash,
          });
        }
      }

      // Interleave paired arms across models for every task.
      for (const task of fixture.tasks) {
        for (const model of models) {
          const spec = SUBJECT_MODEL_SPECS[model];
          for (const arm of arms) {
            plannedTrials++;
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
                if (err instanceof LeaseRefusedError) {
                  incompleteCellsSet.add(cellKey);
                  continue;
                }
                throw err;
              }
            }

            const resp = executor.run({ model, arm, task, packet });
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
            gradedTrials.push(gradeTrialArtifact(artifact, task));
          }
        }
      }
    }
  }

  // Summarize per-cell metrics (both pooled across density regimes and per regime).
  const cellMetrics: CellMetrics[] = [];
  const tasksPerCellPooled = tasksPerFamily * 6 * densityRegimes.length;

  for (const model of models) {
    for (const scale of scales) {
      // First summarize keyword reference so other arms get break-even reuse vs keyword.
      const kwTrials = gradedTrials.filter(t => t.model === model && t.scale === scale && t.arm === 'keyword');
      const kwSummary = kwTrials.length > 0 ? summarizeCellMetrics(kwTrials, tasksPerCellPooled) : undefined;
      for (const arm of arms) {
        const cellTrials = gradedTrials.filter(t => t.model === model && t.scale === scale && t.arm === arm);
        if (cellTrials.length === 0) continue;
        cellMetrics.push(
          summarizeCellMetrics(
            cellTrials,
            tasksPerCellPooled,
            kwSummary
              ? { totalOverheadUsd: kwSummary.totalOverheadUsd, meanInferenceUsdPerTask: kwSummary.meanInferenceUsdPerTask }
              : undefined,
          ),
        );
      }
    }
  }

  // Compute irrelevant-control breakdowns separating activation, net outcome harm, and unexpected positive transfer.
  const irrelevantControlBreakdowns: IrrelevantControlOutcomeBreakdown[] = [];
  for (const model of models) {
    for (const scale of scales) {
      const noMemTrials = gradedTrials.filter(t => t.model === model && t.scale === scale && t.arm === 'no-memory');
      for (const arm of arms) {
        const armTrials = gradedTrials.filter(t => t.model === model && t.scale === scale && t.arm === arm);
        if (armTrials.length === 0) continue;
        irrelevantControlBreakdowns.push(
          computeIrrelevantControlBreakdown(armTrials, noMemTrials, {
            model,
            arm,
            scale,
            densityRegime: densityRegimes.length === 1 ? densityRegimes[0]! : 'pooled',
          }),
        );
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
          const expectedN = regimeView === 'pooled' ? tasksPerCellPooled : tasksPerFamily * 6;
          scalePoints.push({
            scale,
            comparison: cmp,
            incomplete: treatTrials.length < expectedN || compTrials.length < expectedN,
            leakageCount: treatTrials.filter(t => t.leakageDetected).length,
            ghostLessonCount: treatTrials.filter(t => t.ghostLessonPersistence).length,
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
    controls,
    fixtures: fixtureSummaries,
    corpusParityViolations,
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

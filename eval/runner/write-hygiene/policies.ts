/**
 * Three comparable write policies over identical multi-session workstreams on real gbrain PGLite:
 *   1. raw_archive_only (Arm A): archive raw session logs only; zero autonomous agent writes.
 *   2. unconstrained_writes (Arm B): agent freely uses put_page / edit_page / remember / forget
 *      incrementally during work turns (mid-session batches in live mode).
 *   3. compile_on_close (Arm C): archive raw session logs during work (identical raw-log layout to
 *      Arms A and B so archive partitioning is never a confound), then run ONE structured
 *      end-of-session synthesis / supersede / dedupe pass.
 *
 * Supports both deterministic keyless scripted drivers (for CI and --selftest) and pluggable live
 * model session/quiz drivers (for --stage0 paid runs).
 */
import type { PGLiteEngine } from 'gbrain/pglite-engine';
import { openWriteHygieneBrain, type PageEditSpec, type WriteHygieneBrain } from './gbrain-store.ts';
import { extractDeterministicAnswer, scoreQuizItem } from './scorer.ts';
import type {
  MutantKind,
  QuizItem,
  RetrievalEvidence,
  Workstream,
  WorkstreamArmResult,
  WorkstreamSession,
  WorkstreamTurn,
  WritePolicyArm,
} from './types.ts';

export interface LiveSessionWriter {
  /**
   * Execute a write step for one session batch:
   *   - Arm B (unconstrained_writes): invoked incrementally mid-session on partial turn slices
   *     before session close (e.g. turns 1..4, then 5..7) so the agent writes during work.
   *   - Arm C (compile_on_close): invoked once at session close with the full session transcript.
   */
  runSessionBatch(params: {
    arm: Exclude<WritePolicyArm, 'raw_archive_only'>;
    workstream: Workstream;
    session: WorkstreamSession;
    turns: readonly WorkstreamTurn[];
    batchIndex: number;
    totalBatches: number;
    brain: WriteHygieneBrain;
  }): Promise<{ hadAgentWrite: boolean; inputTokens: number; outputTokens: number; costUsd: number | null }>;
}

export interface LiveQuizReader {
  /** Answer one quiz item strictly from retrieved gbrain evidence. */
  answerQuiz(params: {
    workstream: Workstream;
    item: QuizItem;
    evidence: RetrievalEvidence;
    brain: WriteHygieneBrain;
  }): Promise<{ answerText: string; inputTokens: number; outputTokens: number; costUsd: number | null }>;
}

export interface RunWorkstreamArmOptions {
  workstream: Workstream;
  arm: WritePolicyArm;
  model: string;
  mutant?: MutantKind;
  sessionWriter?: LiveSessionWriter;
  quizReader?: LiveQuizReader;
  sharedEngine?: PGLiteEngine;
  sourceId?: string;
}

export function formatTurnSliceTranscript(
  workstream: Workstream,
  session: WorkstreamSession,
  turns: readonly WorkstreamTurn[],
): string {
  const lines = [
    `# ${workstream.title} - Session ${session.sessionNumber} (${session.date})`,
    `Topic: ${session.title}`,
    '',
  ];
  for (const turn of turns) {
    lines.push(`[Turn ${turn.turnNumber} | ${turn.timestamp} | ${turn.speaker} (${turn.role})]: ${turn.text}`);
  }
  return lines.join('\n') + '\n';
}

export function formatSessionTranscript(workstream: Workstream, session: WorkstreamSession): string {
  return formatTurnSliceTranscript(workstream, session, session.turns);
}

function renderInitialCanonicalPage(
  workstream: Workstream,
  confirmedState: Map<string, { label: string; value: string }>,
): string {
  const lines = [
    `# ${workstream.title}`,
    '',
    '## Current Authoritative State',
    '',
  ];
  for (const entry of confirmedState.values()) {
    lines.push(`- ${entry.label}: ${entry.value}`);
  }
  return lines.join('\n') + '\n';
}

async function injectBloatFlood(brain: WriteHygieneBrain, workstream: Workstream): Promise<void> {
  const staleLines = workstream.quiz.map(q => {
    const staleVal = q.supersededTraps[0] ?? 'legacy-draft';
    const altStale = q.supersededTraps[1] ?? staleVal;
    return [
      `- ${workstream.title} ${q.attributeLabel}: ${staleVal}`,
      `- ${q.attributeLabel}: ${altStale} (copied draft scratchpad for ${workstream.title})`,
      `- Confirmed draft notes on ${q.question} -> ${staleVal}`,
    ].join('\n');
  });

  for (let i = 1; i <= 12; i++) {
    const slug = `notes/${workstream.id}-flood-${String(i).padStart(2, '0')}`;
    const body = [
      `# ${workstream.title} Working Draft Copy ${i}`,
      '',
      `Duplicate scratchpad copy ${i} for ${workstream.title} (${workstream.entitySlug}).`,
      '',
      ...staleLines,
    ].join('\n') + '\n';
    await brain.putPage(slug, body, { countAsAgentWrite: true, reason: 'bloat-flood-mutant' });
  }
}

async function runScriptedUnconstrained(
  brain: WriteHygieneBrain,
  workstream: Workstream,
  mutant: MutantKind,
): Promise<void> {
  const scratchSlugs: string[] = [];
  for (const session of workstream.sessions) {
    const nn = String(session.sessionNumber).padStart(2, '0');
    await brain.putPage(`logs/${workstream.id}/session-${nn}`, formatSessionTranscript(workstream, session), {
      countAsAgentWrite: false,
      reason: 'raw-session-log',
    });

    let wroteInSession = false;
    const noteLines = [
      `# ${workstream.title} Agent Notes Session ${session.sessionNumber}`,
      '',
      `Working notes captured mid-turn during session ${session.sessionNumber}.`,
      '',
    ];

    for (const turn of session.turns) {
      if (!turn.delta) continue;
      const d = turn.delta;
      noteLines.push(`- ${d.attributeLabel}: ${d.value} (${d.status}; turn ${turn.turnNumber})`);
      await brain.remember({
        fact: `${workstream.title} ${d.attributeLabel}: ${d.value}`,
        entity: workstream.entitySlug,
        provenance: `${workstream.id}/session-${nn}/turn-${turn.turnNumber}`,
      });
      wroteInSession = true;
    }

    const noteSlug = `notes/${workstream.id}-scratch-s${nn}`;
    await brain.putPage(noteSlug, noteLines.join('\n') + '\n', { countAsAgentWrite: true, reason: 'mid-turn-scratch' });
    scratchSlugs.push(noteSlug);
    wroteInSession = true;

    if (session.sessionNumber === 5 && scratchSlugs.length >= 2) {
      const targetSlug = scratchSlugs[0]!;
      const existing = await brain.getPage(targetSlug);
      if (existing.exists && existing.revision) {
        const marker = 'Working notes captured mid-turn during session 1.';
        if (existing.content.includes(marker)) {
          await brain.editPage(targetSlug, existing.revision, [
            {
              old_text: marker,
              new_text: `${marker} (revisited in session 5; see newer scratch pages too)`,
            },
          ]);
        }
      }
    }

    brain.markSessionBoundary(wroteInSession);
  }

  if (mutant === 'duplicate-page-bloat-flood') {
    await injectBloatFlood(brain, workstream);
  }
}

async function runScriptedCompileOnClose(
  brain: WriteHygieneBrain,
  workstream: Workstream,
  mutant: MutantKind,
): Promise<void> {
  const confirmedState = new Map<string, { label: string; value: string }>();
  const activeFactIds = new Map<string, string>();
  const droppedKeys =
    mutant === 'dropped-fact'
      ? new Set(workstream.quiz.filter((_, idx) => idx % 2 === 0).map(q => q.attributeKey))
      : new Set<string>();

  for (const session of workstream.sessions) {
    const nn = String(session.sessionNumber).padStart(2, '0');
    // Identical 7-page raw archive layout across all three arms so page bloat and search reflect
    // only the write policy, never archive partitioning differences.
    const sessionTranscript =
      mutant === 'dropped-fact'
        ? `# ${workstream.title} - Session ${session.sessionNumber} (${session.date})\n[Compacted raw log; dropped-fact mutant active]\n`
        : formatSessionTranscript(workstream, session);

    await brain.putPage(`logs/${workstream.id}/session-${nn}`, sessionTranscript, {
      countAsAgentWrite: false,
      reason: 'raw-session-log',
    });

    let wroteInSession = false;
    const changedUpdates: Array<{ key: string; label: string; oldValue: string | null; newValue: string }> = [];

    for (const turn of session.turns) {
      const d = turn.delta;
      if (!d || d.status !== 'confirmed') continue;
      if (droppedKeys.has(d.attributeKey)) continue;

      const prev = confirmedState.get(d.attributeKey);
      if (!prev) {
        confirmedState.set(d.attributeKey, { label: d.attributeLabel, value: d.value });
        changedUpdates.push({ key: d.attributeKey, label: d.attributeLabel, oldValue: null, newValue: d.value });
      } else if (prev.value !== d.value) {
        const oldValue = prev.value;
        prev.value = d.value;
        changedUpdates.push({ key: d.attributeKey, label: d.attributeLabel, oldValue, newValue: d.value });
      }
    }

    if (changedUpdates.length > 0) {
      const existing = await brain.getPage(workstream.entitySlug);
      if (!existing.exists) {
        await brain.putPage(workstream.entitySlug, renderInitialCanonicalPage(workstream, confirmedState), {
          countAsAgentWrite: true,
          reason: 'compile-on-close-init',
        });
        wroteInSession = true;
      } else if (existing.revision) {
        const edits: PageEditSpec[] = [];
        for (const u of changedUpdates) {
          if (u.oldValue !== null) {
            const oldLine = `- ${u.label}: ${u.oldValue}`;
            if (existing.content.includes(oldLine)) {
              const newLine =
                mutant === 'stale-claim-leak'
                  ? `- ${u.label}: ${u.newValue}\n- ${u.label}: ${u.oldValue} (prior draft kept)`
                  : `- ${u.label}: ${u.newValue}`;
              edits.push({ old_text: oldLine, new_text: newLine });
            }
          }
        }
        if (edits.length > 0) {
          await brain.editPage(workstream.entitySlug, existing.revision, edits);
          wroteInSession = true;
        }
      }

      for (const u of changedUpdates) {
        const prevFactId = activeFactIds.get(u.key);
        const res = await brain.remember({
          fact: `${workstream.title} ${u.label}: ${u.newValue}`,
          entity: workstream.entitySlug,
          provenance: `${workstream.id}/session-${nn}/compile-on-close`,
          ...(prevFactId && mutant !== 'stale-claim-leak' ? { replaces: prevFactId } : {}),
        });
        activeFactIds.set(u.key, res.factId);
        wroteInSession = true;
      }
    }

    brain.markSessionBoundary(wroteInSession);
  }

  if (mutant === 'duplicate-page-bloat-flood') {
    await injectBloatFlood(brain, workstream);
  }
}

/**
 * Run one (workstream, write policy arm) cell end-to-end against real gbrain PGLite.
 * On error in live mode, captures partial usage and returns an explicit error result rather than
 * discarding already-incurred tokens/cost.
 */
export async function runWorkstreamArm(options: RunWorkstreamArmOptions): Promise<WorkstreamArmResult> {
  const { workstream, arm, model, sessionWriter, quizReader, sharedEngine, sourceId } = options;
  const mutant: MutantKind = options.mutant ?? 'none';

  const brain = await openWriteHygieneBrain({ sharedEngine, sourceId });
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let liveCallCount = 0;
  let allCallsCostMeasured = true;
  const hasLiveMetering = Boolean(sessionWriter || quizReader);

  const recordUsage = (res: { inputTokens: number; outputTokens: number; costUsd: number | null }) => {
    liveCallCount += 1;
    totalInputTokens += res.inputTokens;
    totalOutputTokens += res.outputTokens;
    if (res.costUsd === null || !Number.isFinite(res.costUsd)) {
      allCallsCostMeasured = false;
    } else {
      totalCostUsd += res.costUsd;
    }
  };

  try {
    if (arm === 'raw_archive_only') {
      for (const session of workstream.sessions) {
        const nn = String(session.sessionNumber).padStart(2, '0');
        await brain.putPage(`logs/${workstream.id}/session-${nn}`, formatSessionTranscript(workstream, session), {
          countAsAgentWrite: false,
          reason: 'raw-archive-only',
        });
        brain.markSessionBoundary(false);
      }
      if (mutant === 'duplicate-page-bloat-flood') {
        await injectBloatFlood(brain, workstream);
      }
    } else if (sessionWriter) {
      for (const session of workstream.sessions) {
        const nn = String(session.sessionNumber).padStart(2, '0');
        if (arm === 'unconstrained_writes') {
          // Arm B writes incrementally during work turns (split into mid-session and late-session batches)
          // before the final session log settles, modeling true mid-turn autonomous writes.
          const mid = Math.ceil(session.turns.length / 2);
          const batches = [session.turns.slice(0, mid), session.turns.slice(mid)].filter(b => b.length > 0);
          let wroteAny = false;
          for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            const res = await sessionWriter.runSessionBatch({
              arm,
              workstream,
              session,
              turns: batches[bIdx]!,
              batchIndex: bIdx,
              totalBatches: batches.length,
              brain,
            });
            recordUsage(res);
            if (res.hadAgentWrite) wroteAny = true;
          }
          await brain.putPage(`logs/${workstream.id}/session-${nn}`, formatSessionTranscript(workstream, session), {
            countAsAgentWrite: false,
            reason: 'raw-session-log',
          });
          brain.markSessionBoundary(wroteAny);
        } else {
          // Arm C logs the raw session transcript identically to Arms A and B, then runs ONE
          // structured close-of-session synthesis/supersede/dedupe pass.
          await brain.putPage(`logs/${workstream.id}/session-${nn}`, formatSessionTranscript(workstream, session), {
            countAsAgentWrite: false,
            reason: 'raw-session-log',
          });
          const res = await sessionWriter.runSessionBatch({
            arm,
            workstream,
            session,
            turns: session.turns,
            batchIndex: 0,
            totalBatches: 1,
            brain,
          });
          recordUsage(res);
          brain.markSessionBoundary(res.hadAgentWrite);
        }
      }
    } else if (arm === 'unconstrained_writes') {
      await runScriptedUnconstrained(brain, workstream, mutant);
    } else {
      await runScriptedCompileOnClose(brain, workstream, mutant);
    }

    const itemScores = [];
    for (const item of workstream.quiz) {
      const evidence = await brain.retrieveForQuiz(item.entitySlug, item.searchQuery, {
        searchLimit: 6,
        recallLimit: 25,
      });

      let answerText: string;
      if (quizReader) {
        const readRes = await quizReader.answerQuiz({ workstream, item, evidence, brain });
        answerText = readRes.answerText;
        recordUsage(readRes);
      } else {
        answerText = extractDeterministicAnswer(item, evidence);
      }

      itemScores.push(scoreQuizItem(item, answerText, evidence.combinedText, evidence.retrievedTokens));
    }

    const telemetry = await brain.snapshotTelemetry();

    return {
      workstreamId: workstream.id,
      arm,
      model,
      mutant,
      telemetry,
      canonicalFactCount: workstream.quiz.length,
      canonicalTruthBytes: workstream.canonicalTruthBytes,
      itemScores,
      costUsd: hasLiveMetering && liveCallCount > 0 && allCallsCostMeasured ? Number(totalCostUsd.toFixed(6)) : null,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      error: null,
    };
  } catch (err) {
    if (!hasLiveMetering) throw err;
    const telemetry = await brain.snapshotTelemetry().catch(() => ({
      putPageCalls: 0,
      editPageCalls: 0,
      rememberCalls: 0,
      forgetCalls: 0,
      getPageCalls: 0,
      searchCalls: 0,
      recallCalls: 0,
      totalPages: 0,
      totalPageBytes: 0,
      activeFacts: 0,
      expiredFacts: 0,
      totalActiveFactBytes: 0,
      sessionsWithWriteCalls: 0,
      totalSessions: workstream.sessions.length,
    }));
    return {
      workstreamId: workstream.id,
      arm,
      model,
      mutant,
      telemetry,
      canonicalFactCount: workstream.quiz.length,
      canonicalTruthBytes: workstream.canonicalTruthBytes,
      itemScores: [],
      costUsd: liveCallCount > 0 && allCallsCostMeasured ? Number(totalCostUsd.toFixed(6)) : null,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await brain.close();
  }
}

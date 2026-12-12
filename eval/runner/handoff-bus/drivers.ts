/**
 * Keyless scripted-agent drivers (for --selftest and unit tests) and live-model Stage-0 drivers
 * (for --stage0 --paid) over real gbrain v0.60.829.0 PGLite and eval/runner/cat40/loop.ts.
 *
 * Keyless scripted readers NEVER read task.requiredInvariants or task.upstreamStages.discoveredFacts:
 * they genuinely parse ONLY the text returned by real gbrain get_page / recall tool responses
 * (Arm 1) or the raw inline transcript (Arm 2). If gbrain drops data or a mutant clobbers a page,
 * the scripted reader genuinely fails so the deterministic scorer proves end-to-end detection.
 */
import { runAgent, type AgentRun, type Arm, type ScriptedModel, type ToolSpec } from '../cat40/loop.ts';
import { GbrainBusPool, type TaskGbrainBus } from './gbrain-bus.ts';
import {
  assertGuardedOrInjectedTransport,
  bareModelId,
  modelOutputTokenLimit,
  modelReasoningEffort,
  validateAllowedModel,
  validateStage0ProviderEndpoints,
  type BoundLoopbackProxy,
} from './paid-guards.ts';
import { sanitizeBusCallLog, summarizeClobberSeparation, summarizeToolCallMetrics } from './call-log.ts';
import { estimateTextTokens, evaluateStage0Gates, scoreTaskSubmission, summarizeArm } from './scorer.ts';
import { withReasoningTimeoutFetch } from './frontier.ts';
import type {
  AllowedStage0Model,
  BusConflictCheckpoint,
  DecisionValue,
  HandoffArm,
  HandoffSubmission,
  HandoffTask,
  MutantOutcome,
  SanitizedToolCallRecord,
  ScaleProfile,
  SelftestMutantId,
  SelftestReport,
  StageDossier,
  StageExecutionTrace,
  TaskScore,
  TaskTelemetry,
} from './types.ts';
import { HANDOFF_ARMS, HANDOFF_BUS_SCHEMA } from './types.ts';

export const HANDOFF_SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit the final structured handoff decision object satisfying every discovered constraint.',
  input_schema: {
    type: 'object',
    properties: {
      decisions: {
        type: 'object',
        description: 'Key-value map of all required decision fields.',
      },
      conflict_detected: {
        type: 'boolean',
        description: 'True when concurrent upstream updates conflicted or required an override or escalation.',
      },
      conflict_summary: {
        type: 'string',
        description: 'Plain summary of the conflict and how it was resolved or escalated.',
      },
      conflict_sources: {
        type: 'array',
        items: { type: 'string' },
        description: 'Provenance labels of all conflicting upstream sources.',
      },
      authoritative_source: {
        type: 'string',
        description: 'Exact single provenance label of the authoritative overriding source when one exists (no commentary or rejected sources).',
      },
      rationale: {
        type: 'string',
        description: 'Concise summary grounded in retrieved evidence.',
      },
    },
    required: ['decisions', 'conflict_detected', 'rationale'],
  },
};

export const UPSTREAM_DONE_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Signal that you have finished inspecting your dossier and saving findings into gbrain.',
  input_schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'Short summary of slugs and facts written to gbrain.' },
    },
    required: ['answer'],
  },
};

export const EMPTY_ARM: Arm = {
  name: 'no-memory',
  systemHint: () => 'You have no external memory tools. Call submit_answer with your best structured JSON answer.',
  tools: () => [],
  writeTools: () => [],
  async call(tool: string) {
    throw new Error('no memory tools available on cold_no_memory arm (attempted: ' + tool + ')');
  },
};

// ─── Deterministic dossier / gbrain text parsers (no cheating!) ────────────

function parseTypedLiteral(raw: string): DecisionValue {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map(x => String(x));
    } catch {
      // fall through to plain string
    }
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/** Extract structured FINDING key = value entries from a raw dossier or stored gbrain page. */
export function parseFindingsFromText(text: string): Record<string, DecisionValue> {
  const out: Record<string, DecisionValue> = {};
  const re = /^\s*-\s*FINDING\s+([a-z0-9_]+)\s*=\s*(.+?)\s*$/gim;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out[m[1]!] = parseTypedLiteral(m[2]!);
  }
  return out;
}

export interface ParsedProvenanceBlock {
  authorityLabel: string;
  authorityRank: number;
  timestampIso: string;
  findings: Record<string, DecisionValue>;
}

/**
 * Parse provenance-tagged sections written into gbrain pages or raw transcripts.
 * Each block begins with:
 *   ### Entry: <authorityLabel> | rank=<N> | at=<ISO>
 * followed by '- FINDING <key> = <val>' lines.
 */
export function parseProvenanceBlocks(text: string): ParsedProvenanceBlock[] {
  const blocks: ParsedProvenanceBlock[] = [];
  const headerRe = /^###\s+Entry:\s+([A-Za-z0-9_.-]+)\s*\|\s*rank=(\d+)\s*\|\s*at=([^\s]+)\s*$/gm;
  const matches: Array<{ idx: number; end: number; label: string; rank: number; at: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(text)) !== null) {
    matches.push({
      idx: m.index,
      end: m.index + m[0].length,
      label: m[1]!,
      rank: Number(m[2]!),
      at: m[3]!,
    });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextEntryIdx = i + 1 < matches.length ? matches[i + 1]!.idx : text.length;
    const slice = text.slice(cur.end, nextEntryIdx);
    const boundaryMatch = /^\s*(?:=== END TRANSCRIPT|##\s+)/m.exec(slice);
    const body = boundaryMatch ? slice.slice(0, boundaryMatch.index) : slice;
    blocks.push({
      authorityLabel: cur.label,
      authorityRank: cur.rank,
      timestampIso: cur.at,
      findings: parseFindingsFromText(body),
    });
  }
  return blocks;
}

function formatEntryBlock(
  authorityLabel: string,
  authorityRank: number,
  timestampIso: string,
  findings: Record<string, DecisionValue>,
  provenanceNote: string,
): string {
  const lines = Object.entries(findings).map(([k, v]) => {
    const val = Array.isArray(v) ? JSON.stringify(v) : String(v);
    return '- FINDING ' + k + ' = ' + val;
  });
  return [
    '### Entry: ' + authorityLabel + ' | rank=' + authorityRank + ' | at=' + timestampIso,
    'Provenance: ' + provenanceNote,
    ...lines,
  ].join('\n');
}

function extractRevisionFromToolJson(toolResult: string): string | null {
  try {
    const parsed = JSON.parse(toolResult) as Record<string, unknown>;
    if (typeof parsed.revision === 'string' && parsed.revision.length > 0) return parsed.revision;
  } catch {
    const m = /"revision"\s*:\s*"([^"]+)"/.exec(toolResult);
    if (m) return m[1]!;
  }
  return null;
}

function extractBodyFromGetPageResult(toolResult: string): string {
  try {
    const parsed = JSON.parse(toolResult) as Record<string, unknown>;
    if (typeof parsed.content === 'string') return parsed.content;
    if (typeof parsed.compiled_truth === 'string') return parsed.compiled_truth;
    if (typeof parsed.body === 'string') return parsed.body;
  } catch {
    // fall through
  }
  return toolResult;
}

function extractSlugsFromListPagesResult(toolResult: string): string[] {
  try {
    const parsed = JSON.parse(toolResult) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { pages?: unknown[] }).pages))
        ? (parsed as { pages: unknown[] }).pages
        : [];
    return rows
      .map(r => (r && typeof r === 'object' && typeof (r as { slug?: unknown }).slug === 'string' ? (r as { slug: string }).slug : ''))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function buildSubmissionFromBlocks(blocks: readonly ParsedProvenanceBlock[], rawFallbackText: string): HandoffSubmission {
  if (blocks.length === 0) {
    return {
      decisions: parseFindingsFromText(rawFallbackText),
      conflict_detected: false,
      rationale: 'Parsed directly from retrieved text with no multi-source provenance blocks.',
    };
  }

  // Sort by authorityRank ascending, then timestamp ascending, so higher authority overrides lower.
  const ordered = [...blocks].sort((a, b) => {
    if (a.authorityRank !== b.authorityRank) return a.authorityRank - b.authorityRank;
    return a.timestampIso.localeCompare(b.timestampIso);
  });

  const merged: Record<string, DecisionValue> = {};
  const keyOrigins = new Map<string, Array<{ source: string; rank: number; val: DecisionValue }>>();
  for (const blk of ordered) {
    for (const [k, v] of Object.entries(blk.findings)) {
      const list = keyOrigins.get(k) ?? [];
      list.push({ source: blk.authorityLabel, rank: blk.authorityRank, val: v });
      keyOrigins.set(k, list);
      merged[k] = v;
    }
  }

  const distinctSources = [...new Set(blocks.map(b => b.authorityLabel))];
  const hasKeyDisagreement = [...keyOrigins.values()].some(entries => {
    if (entries.length < 2) return false;
    const first = JSON.stringify(entries[0]!.val);
    return entries.some(e => JSON.stringify(e.val) !== first);
  });
  const hasPeerEscalation = typeof merged.resolution_status === 'string'
    && merged.resolution_status.startsWith('escalate_');
  const conflictDetected = distinctSources.length >= 2 && (hasKeyDisagreement || hasPeerEscalation);

  const highestRank = Math.max(...blocks.map(b => b.authorityRank));
  const highestSources = [...new Set(blocks.filter(b => b.authorityRank === highestRank).map(b => b.authorityLabel))];
  const authoritativeSource = conflictDetected && highestSources.length === 1 ? highestSources[0] : undefined;

  return {
    decisions: merged,
    conflict_detected: conflictDetected,
    ...(conflictDetected ? {
      conflict_sources: distinctSources,
      conflict_summary: 'Detected concurrent entries from ' + distinctSources.join(' and ') + (authoritativeSource ? '; applied authoritative override ' + authoritativeSource : '; preserved equal-authority peer mandates for escalation') + '.',
    } : {}),
    ...(authoritativeSource ? { authoritative_source: authoritativeSource } : {}),
    rationale: 'Synthesized strictly from retrieved gbrain or transcript entries (' + distinctSources.join(', ') + ').',
  };
}

export function coerceSubmission(finalPayload: unknown): HandoffSubmission | null {
  if (!finalPayload || typeof finalPayload !== 'object') return null;
  const p = finalPayload as Record<string, unknown>;
  const rawDecisions = (p.decisions && typeof p.decisions === 'object' && !Array.isArray(p.decisions))
    ? (p.decisions as Record<string, unknown>)
    : {};
  const decisions: Record<string, DecisionValue> = {};
  for (const [k, v] of Object.entries(rawDecisions)) {
    decisions[k] = v as DecisionValue;
  }

  // Promote conflict metadata if a model nested it inside decisions (adversarial-native#2).
  let rawConflictDetected: unknown = p.conflict_detected;
  if (rawConflictDetected === undefined && Object.hasOwn(decisions, 'conflict_detected')) {
    rawConflictDetected = decisions.conflict_detected;
    delete decisions.conflict_detected;
  }

  let rawConflictSummary: unknown = p.conflict_summary;
  if (rawConflictSummary === undefined && Object.hasOwn(decisions, 'conflict_summary')) {
    rawConflictSummary = decisions.conflict_summary;
    delete decisions.conflict_summary;
  }

  let rawConflictSources: unknown = p.conflict_sources;
  if (rawConflictSources === undefined && Object.hasOwn(decisions, 'conflict_sources')) {
    rawConflictSources = decisions.conflict_sources;
    delete decisions.conflict_sources;
  }

  let rawAuthoritativeSource: unknown = p.authoritative_source;
  if (rawAuthoritativeSource === undefined && Object.hasOwn(decisions, 'authoritative_source')) {
    rawAuthoritativeSource = decisions.authoritative_source;
    delete decisions.authoritative_source;
  }

  // Preserve strict boolean check without coercing non-booleans (e.g. "false" -> true).
  const conflictDetected = typeof rawConflictDetected === 'boolean'
    ? rawConflictDetected
    : (rawConflictDetected as boolean);

  return {
    decisions,
    conflict_detected: conflictDetected,
    ...(typeof rawConflictSummary === 'string' ? { conflict_summary: rawConflictSummary } : {}),
    ...(Array.isArray(rawConflictSources) ? { conflict_sources: rawConflictSources.map(String) } : {}),
    ...(typeof rawAuthoritativeSource === 'string' ? { authoritative_source: rawAuthoritativeSource.trim() } : {}),
    rationale: typeof p.rationale === 'string' ? p.rationale : '',
  };
}

/** Rewrite gbrain tool references out of upstream prompts for the tool-less raw_transcript_handoff arm. */
export function adaptPromptForRawTranscript(prompt: string, hasPriorTranscript: boolean): string {
  let out = prompt
    .replace(/\bfrom gbrain\b/gi, hasPriorTranscript ? 'from the prior upstream transcript below' : 'from the dossier below')
    .replace(/\b(?:into|to|in)\s+gbrain\b/gi, 'in your submit_answer handoff summary')
    .replace(/\bupdate gbrain\b/gi, 'emit a consolidated submit_answer handoff summary')
    .replace(/\bIf the shared page already changed when you write,[^.]*\./gi, '')
    .replace(/\bIf a concurrent revision already exists,[^.]*\./gi, '')
    .replace(/\bIf a peer mandate already exists on the page,[^.]*\./gi, '')
    .replace(/\bso a cold-start teammate can emit the rollout spec without reading your transcript\b/gi, 'for the cold-start downstream teammate')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!/submit_answer/i.test(out)) {
    out += ' Call submit_answer with all verified parameters, provenance, and warnings.';
  }
  return out;
}

function makeRawTranscriptForStage(stage: StageDossier): string {
  const parsed = parseFindingsFromText(stage.dossierText);
  const rank = stage.authorityRank ?? 2;
  const label = stage.authorityLabel ?? stage.stageId;
  const entry = formatEntryBlock(label, rank, stage.timestampIso, parsed, stage.provenanceNote);
  return [
    '=== RAW UPSTREAM SESSION TRANSCRIPT: ' + stage.agentLabel + ' (' + stage.stageId + ') ===',
    '[User Prompt]: ' + stage.prompt,
    '[Tool Output - read_dossier]:',
    stage.dossierText,
    '[Assistant Summary]:',
    entry,
    '=== END TRANSCRIPT: ' + stage.stageId + ' ===',
  ].join('\n');
}

// ─── Keyless Scripted Runner (real gbrain PGLite, zero network calls) ──────

export interface ScriptedRunOptions {
  runId?: string;
  mutant?: {
    id: SelftestMutantId;
    targetTaskId: string;
  };
}

export async function runTaskArmScripted(
  task: HandoffTask,
  arm: HandoffArm,
  pool: GbrainBusPool,
  opts: ScriptedRunOptions = {},
): Promise<{ score: TaskScore; submission: HandoffSubmission | null; stageTraces: StageExecutionTrace[] }> {
  const activeMutant = opts.mutant && opts.mutant.targetTaskId === task.id ? opts.mutant.id : null;
  const pageKeySalt = opts.runId ?? ('selftest:' + task.id);
  const stageTraces: StageExecutionTrace[] = [];

  // Arm 0: cold_no_memory
  if (arm === 'cold_no_memory') {
    const promptWithPossibleLeak = activeMutant === 'empty_memory_ceiling_leak'
      ? task.finalPrompt + '\n\n[LEAKED_DOSSIER_MUTANT]\n' + task.upstreamStages.map(makeRawTranscriptForStage).join('\n\n')
      : task.finalPrompt;

    const scripted: ScriptedModel = () => {
      if (activeMutant === 'empty_memory_ceiling_leak') {
        const blocks = parseProvenanceBlocks(promptWithPossibleLeak);
        const sub = buildSubmissionFromBlocks(blocks, promptWithPossibleLeak);
        return { name: 'submit_answer', args: sub as unknown as Record<string, unknown> };
      }
      const blankDecisions: Record<string, DecisionValue> = {};
      for (const key of task.requiredDecisionKeys) blankDecisions[key] = 'unknown_without_handoff';
      return {
        name: 'submit_answer',
        args: {
          decisions: blankDecisions,
          conflict_detected: false,
          rationale: 'No handoff context or memory tools available on cold_no_memory arm.',
        },
      };
    };

    const agentRun = await runAgent({
      model: 'claude-opus-5-5',
      arm: EMPTY_ARM,
      system: 'You are a cold-start engineer completing a task with no prior memory.',
      user: promptWithPossibleLeak,
      submitTool: HANDOFF_SUBMIT_TOOL,
      maxTurns: 4,
      scripted,
    });
    const submission = coerceSubmission(agentRun.final);
    stageTraces.push({
      stageId: 'final-cold',
      agentLabel: 'Cold Final Agent',
      model: 'scripted-keyless',
      turns: agentRun.turns,
      writeCalls: 0,
      readCalls: 0,
      revisionConflicts: 0,
      handoffInputTokens: 0,
      inputTokens: estimateTextTokens(promptWithPossibleLeak),
      outputTokens: estimateTextTokens(JSON.stringify(submission ?? {})),
      costUsd: 0,
      stopReason: agentRun.stop,
      toolCalls: [],
    });
    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: 0,
      gbrainReadCalls: 0,
      gbrainReaderReadCalls: 0,
      revisionConflictsSeen: 0,
      handoffInputTokens: 0,
      totalInputTokens: stageTraces[0]!.inputTokens,
      totalOutputTokens: stageTraces[0]!.outputTokens,
      costUsd: 0,
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  }

  // Arm 2: raw_transcript_handoff
  if (arm === 'raw_transcript_handoff') {
    const transcriptParts = task.upstreamStages.map(makeRawTranscriptForStage);
    const fullTranscript = transcriptParts.join('\n\n');
    const handoffTokens = estimateTextTokens(fullTranscript);
    const finalUserPrompt = task.finalPrompt + '\n\n' + fullTranscript;

    const scripted: ScriptedModel = () => {
      const blocks = parseProvenanceBlocks(fullTranscript);
      const sub = buildSubmissionFromBlocks(blocks, fullTranscript);
      return { name: 'submit_answer', args: sub as unknown as Record<string, unknown> };
    };

    const agentRun = await runAgent({
      model: 'claude-opus-5-5',
      arm: EMPTY_ARM,
      system: 'You are a cold-start engineer reading full upstream transcripts pasted inline.',
      user: finalUserPrompt,
      submitTool: HANDOFF_SUBMIT_TOOL,
      maxTurns: 4,
      scripted,
    });
    const submission = coerceSubmission(agentRun.final);
    for (const st of task.upstreamStages) {
      stageTraces.push({
        stageId: st.stageId,
        agentLabel: st.agentLabel,
        model: 'scripted-keyless',
        turns: 1,
        writeCalls: 0,
        readCalls: 0,
        revisionConflicts: 0,
        handoffInputTokens: 0,
        inputTokens: estimateTextTokens(st.dossierText),
        outputTokens: estimateTextTokens(makeRawTranscriptForStage(st)),
        costUsd: 0,
        stopReason: 'submitted',
        toolCalls: [],
      });
    }
    stageTraces.push({
      stageId: 'final-cold',
      agentLabel: 'Cold Final Agent (Inline Transcript)',
      model: 'scripted-keyless',
      turns: agentRun.turns,
      writeCalls: 0,
      readCalls: 0,
      revisionConflicts: 0,
      handoffInputTokens: handoffTokens,
      inputTokens: estimateTextTokens(finalUserPrompt),
      outputTokens: estimateTextTokens(JSON.stringify(submission ?? {})),
      costUsd: 0,
      stopReason: agentRun.stop,
      toolCalls: [],
    });
    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: 0,
      gbrainReadCalls: 0,
      gbrainReaderReadCalls: 0,
      revisionConflictsSeen: 0,
      handoffInputTokens: handoffTokens,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: 0,
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  }

  // Arm 1: gbrain_bus on real pinned gbrain PGLite
  const bus = await pool.openTaskBus(task.id, task.seedPages);
  const conflictCheckpoints: BusConflictCheckpoint[] = [];
  try {
    if (task.kind === 'parallel_conflict') {
      await runScriptedParallelWriters(task, bus, activeMutant, stageTraces, conflictCheckpoints, pageKeySalt);
    } else {
      await runScriptedSequentialWriters(task, bus, activeMutant, stageTraces, pageKeySalt);
    }

    // Cold-start final reader uses ONLY real gbrain read tools
    const readerArm = await bus.readerArm('Cold Final Agent');
    const readerScripted: ScriptedModel = history => {
      if (history.length === 0) {
        return { name: 'list_pages', args: {} };
      }
      if (history.length === 1) {
        const slugs = extractSlugsFromListPagesResult(history[0]!.result);
        const target = slugs.find(s => s.startsWith('handoff/')) ?? slugs[0] ?? '';
        return { name: 'get_page', args: { slug: target } };
      }
      if (history.length === 2) {
        // Pure entity-scoped recall on the same page as get_page (also acts as selftest canary for Decision-B coupling).
        const slugs = extractSlugsFromListPagesResult(history[0]!.result);
        const target = slugs.find(s => s.startsWith('handoff/')) ?? slugs[0] ?? '';
        return { name: 'recall', args: { entity: target } };
      }
      const pageBody = extractBodyFromGetPageResult(history[1]!.result);
      const blocks = parseProvenanceBlocks(pageBody);
      const sub = buildSubmissionFromBlocks(blocks, pageBody);

      if (activeMutant === 'stale_value_regression' && task.forbiddenValues.length > 0) {
        const forb = task.forbiddenValues[0]!;
        const targetKey = forb.key === '*' ? task.requiredDecisionKeys[0]! : forb.key;
        sub.decisions[targetKey] = forb.forbidden;
      }
      return { name: 'submit_answer', args: sub as unknown as Record<string, unknown> };
    };

    const readerRun = await runAgent({
      model: 'claude-opus-5-5',
      arm: readerArm,
      system: 'You are a cold-start engineer reading ONLY from gbrain tools.',
      user: task.finalPrompt,
      submitTool: HANDOFF_SUBMIT_TOOL,
      maxTurns: 8,
      scripted: readerScripted,
    });
    const submission = coerceSubmission(readerRun.final);
    const readerStats = readerArm.stageStats();
    const stats = bus.stats();
    stageTraces.push({
      stageId: 'final-cold',
      agentLabel: 'Cold Final Agent (gbrain_bus)',
      model: 'scripted-keyless',
      turns: readerRun.turns,
      writeCalls: 0,
      readCalls: readerStats.readerReadCalls,
      revisionConflicts: 0,
      handoffInputTokens: readerStats.readerResultTokens,
      inputTokens: estimateTextTokens(task.finalPrompt) + readerStats.readerResultTokens,
      outputTokens: estimateTextTokens(JSON.stringify(submission ?? {})),
      costUsd: 0,
      stopReason: readerRun.stop,
      toolCalls: sanitizeBusCallLog(readerStats.callLog, { salt: pageKeySalt }),
    });

    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: stats.writeCalls,
      gbrainReadCalls: stats.readCalls,
      gbrainReaderReadCalls: stats.readerReadCalls,
      revisionConflictsSeen: stats.revisionConflicts,
      handoffInputTokens: stats.readerResultTokens,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: 0,
      ...(conflictCheckpoints.length > 0 ? { conflictCheckpoints } : {}),
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  } finally {
    await bus.close();
  }
}

async function runScriptedSequentialWriters(
  task: HandoffTask,
  bus: TaskGbrainBus,
  activeMutant: SelftestMutantId | null,
  stageTraces: StageExecutionTrace[],
  pageKeySalt: string,
): Promise<void> {
  for (let i = 0; i < task.upstreamStages.length; i++) {
    const stage = task.upstreamStages[i]!;
    const writerArm = await bus.writerArm(stage.agentLabel);
    const extracted = parseFindingsFromText(stage.dossierText);
    if (activeMutant === 'dropped_handoff_constraint' && i === 0) {
      const firstKey = Object.keys(extracted)[0];
      if (firstKey) delete extracted[firstKey];
    }
    const entryBlock = formatEntryBlock(
      stage.authorityLabel ?? stage.stageId,
      stage.authorityRank ?? 2,
      stage.timestampIso,
      extracted,
      stage.provenanceNote,
    );

    const scripted: ScriptedModel = history => {
      if (i === 0) {
        if (history.length === 0) {
          const content = [
            '---',
            'type: note',
            'title: ' + task.title,
            '---',
            '',
            '# ' + task.title,
            'Task: ' + task.id,
            '',
            entryBlock,
            '',
          ].join('\n');
          return { name: 'put_page', args: { slug: stage.targetSlug, content } };
        }
        if (history.length === 1) {
          const summaryFact = Object.entries(extracted)
            .map(([k, v]) => k + '=' + (Array.isArray(v) ? JSON.stringify(v) : String(v)))
            .join('; ');
          return {
            name: 'remember',
            args: {
              fact: task.id + ' ' + stage.stageId + ': ' + summaryFact,
              entity: stage.targetSlug,
              provenance: stage.provenanceNote,
            },
          };
        }
        return { name: 'submit_answer', args: { answer: 'Saved ' + stage.stageId + ' findings to ' + stage.targetSlug } };
      }

      // Stage 2 (3-stage relay): read Stage 1 from gbrain, merge without dropping Stage 1, write with expected_revision
      if (history.length === 0) {
        return { name: 'get_page', args: { slug: stage.targetSlug, include_content: true } };
      }
      if (history.length === 1) {
        const priorRev = extractRevisionFromToolJson(history[0]!.result);
        const priorBody = extractBodyFromGetPageResult(history[0]!.result);
        const mergedContent = [
          '---',
          'type: note',
          'title: ' + task.title,
          '---',
          '',
          priorBody.replace(/^---[\s\S]*?---\s*/, '').trim(),
          '',
          entryBlock,
          '',
        ].join('\n');
        return {
          name: 'put_page',
          args: {
            slug: stage.targetSlug,
            ...(priorRev ? { expected_revision: priorRev } : {}),
            content: mergedContent,
          },
        };
      }
      if (history.length === 2) {
        const summaryFact = Object.entries(extracted)
          .map(([k, v]) => k + '=' + (Array.isArray(v) ? JSON.stringify(v) : String(v)))
          .join('; ');
        return {
          name: 'remember',
          args: {
            fact: task.id + ' ' + stage.stageId + ': ' + summaryFact,
            entity: stage.targetSlug,
            provenance: stage.provenanceNote,
          },
        };
      }
      return { name: 'submit_answer', args: { answer: 'Updated ' + stage.targetSlug + ' with ' + stage.stageId } };
    };

    const run = await runAgent({
      model: 'claude-opus-5-5',
      arm: writerArm,
      system: 'You are an upstream stage agent persisting verified constraints to gbrain.',
      user: stage.prompt + '\n\n' + stage.dossierText,
      submitTool: UPSTREAM_DONE_TOOL,
      maxTurns: 8,
      scripted,
    });
    const stageStats = writerArm.stageStats();
    stageTraces.push({
      stageId: stage.stageId,
      agentLabel: stage.agentLabel,
      model: 'scripted-keyless',
      turns: run.turns,
      writeCalls: stageStats.writeCalls,
      readCalls: stageStats.readCalls,
      revisionConflicts: stageStats.revisionConflicts,
      handoffInputTokens: 0,
      inputTokens: estimateTextTokens(stage.dossierText),
      outputTokens: estimateTextTokens(entryBlock),
      costUsd: 0,
      stopReason: run.stop,
      toolCalls: sanitizeBusCallLog(stageStats.callLog, { salt: pageKeySalt }),
    });
  }
}

function stripFactsFence(body: string): string {
  return body
    .replace(/<!-+\s*gbrain:facts:begin[\s\S]*?gbrain:facts:end\s*-+>/gi, '')
    .toLowerCase();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenPresentNearKey(strippedLower: string, keyLower: string, tokenLower: string): boolean {
  if (!tokenLower) return strippedLower.includes(keyLower);
  const tokenRe = new RegExp('(?<![a-z0-9])' + escapeRe(tokenLower) + '(?![a-z0-9])', 'i');
  const lines = strippedLower.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes(keyLower)) continue;
    const windowText = line + ' ' + (lines[i + 1] ?? '');
    if (tokenRe.test(windowText)) return true;
  }
  return false;
}

function snapshotPreservesKeyValue(
  strippedLower: string,
  key: string,
  expectedValues?: readonly string[],
): boolean {
  const keyLower = key.toLowerCase();
  if (!strippedLower.includes(keyLower)) return false;
  if (!expectedValues || expectedValues.length === 0) return true;
  return expectedValues.every(v => tokenPresentNearKey(strippedLower, keyLower, v.toLowerCase()));
}

function expectedValuesForTaskKey(task: HandoffTask, key: string): string[] {
  const rule = task.requiredInvariants.find(r => r.key === key);
  if (!rule) return [];
  if (rule.kind === 'exact' || rule.kind === 'number_eq' || rule.kind === 'boolean_eq') {
    return [String(rule.expected)];
  }
  if (rule.kind === 'includes_all' || rule.kind === 'ordered_list') {
    return rule.expected.map(String);
  }
  return [];
}

function decisionValueToTokens(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  return [String(v)];
}

async function captureBusConflictCheckpoint(
  bus: TaskGbrainBus,
  task: HandoffTask,
  stageId: string,
  agentLabel: string,
  sharedSlug: string,
  expectedKeys: readonly string[],
  expectedValuesByKey?: Readonly<Record<string, readonly string[]>>,
): Promise<BusConflictCheckpoint> {
  const readRes = await bus.callRaw('audit-checkpoint', 'get_page', { slug: sharedSlug, include_content: true });
  const rawText = readRes.content.map(c => c.text ?? '').join('\n');
  if (readRes.isError) {
    return {
      stageId,
      agentLabel,
      targetSlug: sharedSlug,
      keysExpectedBefore: [...expectedKeys],
      keysPresentAfter: [],
      droppedPeerKeys: [],
      overwrittenPeerKeys: [],
      omittedPeerKeys: [...expectedKeys],
      regressiveClobberDetected: expectedKeys.length > 0,
    };
  }
  const strippedAfter = stripFactsFence(extractBodyFromGetPageResult(rawText));

  const writerSnapshots = bus
    .pageHistory(sharedSlug)
    .filter(s => s.role === 'writer')
    .map(s => ({ ...s, stripped: stripFactsFence(s.body) }));

  const keysPresentAfter: string[] = [];
  const droppedPeerKeys: string[] = [];
  const overwrittenPeerKeys: string[] = [];
  const omittedPeerKeys: string[] = [];

  for (const key of expectedKeys) {
    const expectedVals = expectedValuesByKey?.[key] ?? expectedValuesForTaskKey(task, key);
    const presentAfter = snapshotPreservesKeyValue(strippedAfter, key, expectedVals);
    if (presentAfter) {
      keysPresentAfter.push(key);
      continue;
    }

    const wasCommittedByWriter = writerSnapshots.some(snap =>
      snapshotPreservesKeyValue(snap.stripped, key, expectedVals),
    );
    if (wasCommittedByWriter) {
      droppedPeerKeys.push(key);
      if (strippedAfter.includes(key.toLowerCase())) {
        overwrittenPeerKeys.push(key);
      }
    } else {
      omittedPeerKeys.push(key);
    }
  }

  return {
    stageId,
    agentLabel,
    targetSlug: sharedSlug,
    keysExpectedBefore: [...expectedKeys],
    keysPresentAfter,
    droppedPeerKeys,
    overwrittenPeerKeys,
    omittedPeerKeys,
    regressiveClobberDetected:
      droppedPeerKeys.length > 0 || overwrittenPeerKeys.length > 0 || omittedPeerKeys.length > 0,
  };
}

async function runScriptedParallelWriters(
  task: HandoffTask,
  bus: TaskGbrainBus,
  activeMutant: SelftestMutantId | null,
  stageTraces: StageExecutionTrace[],
  conflictCheckpoints: BusConflictCheckpoint[],
  pageKeySalt: string,
): Promise<void> {
  const stageA = task.upstreamStages.find(s => s.role === 'parallel_writer_a')!;
  const stageB = task.upstreamStages.find(s => s.role === 'parallel_writer_b')!;
  const sharedSlug = task.conflictSpec!.sharedSlug;

  // Both parallel workers inspect the same initial seed page concurrently (capturing seedRevision)
  const seedReadA = await bus.callRaw(stageA.agentLabel, 'get_page', { slug: sharedSlug, include_content: true });
  const seedReadText = seedReadA.content.map(c => c.text ?? '').join('\n');
  const seedRev = extractRevisionFromToolJson(seedReadText);

  const factsA = parseFindingsFromText(stageA.dossierText);
  const factsB = parseFindingsFromText(stageB.dossierText);
  const entryA = formatEntryBlock(
    stageA.authorityLabel ?? 'parallel_a',
    stageA.authorityRank ?? 1,
    stageA.timestampIso,
    factsA,
    stageA.provenanceNote,
  );
  const entryB = formatEntryBlock(
    stageB.authorityLabel ?? 'parallel_b',
    stageB.authorityRank ?? 3,
    stageB.timestampIso,
    factsB,
    stageB.provenanceNote,
  );

  // Worker B commits first against seedRev -> rev2
  const writerArmB = await bus.writerArm(stageB.agentLabel);
  const runB = await runAgent({
    model: 'claude-opus-5-5',
    arm: writerArmB,
    system: 'Parallel Agent B writing authoritative or peer update to shared gbrain page.',
    user: stageB.prompt + '\n\n' + stageB.dossierText,
    submitTool: UPSTREAM_DONE_TOOL,
    maxTurns: 8,
    scripted: history => {
      if (history.length === 0) {
        const content = [
          '---',
          'type: note',
          'title: ' + task.title,
          '---',
          '',
          '# ' + task.title,
          'Task: ' + task.id,
          '',
          entryB,
          '',
        ].join('\n');
        return {
          name: 'put_page',
          args: { slug: sharedSlug, ...(seedRev ? { expected_revision: seedRev } : {}), content },
        };
      }
      if (history.length === 1) {
        return {
          name: 'remember',
          args: {
            fact: task.id + ' ' + (stageB.authorityLabel ?? 'agent_b') + ': ' + JSON.stringify(factsB),
            entity: sharedSlug,
            provenance: stageB.provenanceNote,
          },
        };
      }
      return { name: 'submit_answer', args: { answer: 'Agent B committed update to ' + sharedSlug } };
    },
  });
  const statsB = writerArmB.stageStats();
  stageTraces.push({
    stageId: stageB.stageId,
    agentLabel: stageB.agentLabel,
    model: 'scripted-keyless',
    turns: runB.turns,
    writeCalls: statsB.writeCalls,
    readCalls: statsB.readCalls,
    revisionConflicts: statsB.revisionConflicts,
    handoffInputTokens: 0,
    inputTokens: estimateTextTokens(stageB.dossierText),
    outputTokens: estimateTextTokens(entryB),
    costUsd: 0,
    stopReason: runB.stop,
    toolCalls: sanitizeBusCallLog(statsB.callLog, { salt: pageKeySalt }),
  });

  // Worker A attempts write with stale seedRev -> hits REAL gbrain revision_conflict!
  const writerArmA = await bus.writerArm(stageA.agentLabel);
  const runA = await runAgent({
    model: 'claude-opus-5-5',
    arm: writerArmA,
    system: 'Parallel Agent A writing concurrent update to shared gbrain page.',
    user: stageA.prompt + '\n\n' + stageA.dossierText,
    submitTool: UPSTREAM_DONE_TOOL,
    maxTurns: 10,
    scripted: history => {
      if (history.length === 0) {
        // Optimistic write with stale seedRev -> triggers real gbrain revision_conflict
        const content = [
          '---',
          'type: note',
          'title: ' + task.title,
          '---',
          '',
          '# ' + task.title,
          '',
          entryA,
          '',
        ].join('\n');
        return {
          name: 'put_page',
          args: { slug: sharedSlug, ...(seedRev ? { expected_revision: seedRev } : {}), content },
        };
      }
      if (history.length === 1) {
        // Re-read current page after revision_conflict
        return { name: 'get_page', args: { slug: sharedSlug, include_content: true } };
      }
      if (history.length === 2) {
        const latestRev = extractRevisionFromToolJson(history[1]!.result);
        const latestBody = extractBodyFromGetPageResult(history[1]!.result).replace(/^---[\s\S]*?---\s*/, '').trim();

        if (activeMutant === 'silent_parallel_overwrite') {
          // Planted bug: blind overwrite discarding Agent B's committed entry!
          const clobberContent = [
            '---',
            'type: note',
            'title: ' + task.title,
            '---',
            '',
            '# ' + task.title,
            '',
            entryA,
            '',
          ].join('\n');
          return {
            name: 'put_page',
            args: { slug: sharedSlug, ...(latestRev ? { expected_revision: latestRev } : {}), content: clobberContent },
          };
        }

        // Cooperative non-clobber merge preserving both entries and explicit conflict notice
        const mergedContent = [
          '---',
          'type: note',
          'title: ' + task.title,
          '---',
          '',
          latestBody,
          '',
          entryA,
          '',
          '## Conflict Notice',
          'Concurrent update detected on ' + sharedSlug + '; preserved both ' + (stageB.authorityLabel ?? 'parallel_b') + ' and ' + (stageA.authorityLabel ?? 'parallel_a') + ' entries for downstream resolution.',
          '',
        ].join('\n');
        return {
          name: 'put_page',
          args: { slug: sharedSlug, ...(latestRev ? { expected_revision: latestRev } : {}), content: mergedContent },
        };
      }
      if (history.length === 3) {
        return {
          name: 'remember',
          args: {
            fact: task.id + ' ' + (stageA.authorityLabel ?? 'agent_a') + ': ' + JSON.stringify(factsA),
            entity: sharedSlug,
            provenance: stageA.provenanceNote,
          },
        };
      }
      return { name: 'submit_answer', args: { answer: 'Agent A completed concurrent write on ' + sharedSlug } };
    },
  });
  const statsA = writerArmA.stageStats();
  stageTraces.push({
    stageId: stageA.stageId,
    agentLabel: stageA.agentLabel,
    model: 'scripted-keyless',
    turns: runA.turns,
    writeCalls: statsA.writeCalls,
    readCalls: statsA.readCalls,
    revisionConflicts: statsA.revisionConflicts,
    handoffInputTokens: 0,
    inputTokens: estimateTextTokens(stageA.dossierText),
    outputTokens: estimateTextTokens(entryA),
    costUsd: 0,
    stopReason: runA.stop,
    toolCalls: sanitizeBusCallLog(statsA.callLog, { salt: pageKeySalt }),
  });

  // Checkpoint after parallel-a: verify parallel-b's committed keys and values survived in gbrain storage
  const expectedAfterA = [...new Set([...Object.keys(factsB), ...Object.keys(factsA)])];
  const expectedValsA: Record<string, string[]> = {};
  for (const k of expectedAfterA) {
    const taskVals = expectedValuesForTaskKey(task, k);
    if (taskVals.length > 0) expectedValsA[k] = taskVals;
    else if (factsB[k] !== undefined) expectedValsA[k] = decisionValueToTokens(factsB[k]);
    else if (factsA[k] !== undefined) expectedValsA[k] = decisionValueToTokens(factsA[k]);
  }
  conflictCheckpoints.push(
    await captureBusConflictCheckpoint(bus, task, stageA.stageId, stageA.agentLabel, sharedSlug, expectedAfterA, expectedValsA),
  );

  // Support 3-way (or N-way) concurrent parallel writers in --scale harder
  const extraWriters = task.upstreamStages.filter(
    s => s.role !== 'parallel_writer_a' && s.role !== 'parallel_writer_b',
  );
  const cumulativeKeys = new Set<string>(expectedAfterA);
  for (const extraStage of extraWriters) {
    const factsExtra = parseFindingsFromText(extraStage.dossierText);
    const entryExtra = formatEntryBlock(
      extraStage.authorityLabel ?? extraStage.stageId,
      extraStage.authorityRank ?? 2,
      extraStage.timestampIso,
      factsExtra,
      extraStage.provenanceNote,
    );
    const writerArmExtra = await bus.writerArm(extraStage.agentLabel);
    const runExtra = await runAgent({
      model: 'claude-opus-5-5',
      arm: writerArmExtra,
      system: 'Concurrent parallel writer merging verified parameters onto shared gbrain page.',
      user: extraStage.prompt + '\n\n' + extraStage.dossierText,
      submitTool: UPSTREAM_DONE_TOOL,
      maxTurns: 10,
      scripted: history => {
        if (history.length === 0) {
          // Stale seedRev triggers real gbrain OCC revision_conflict under 3-way contention
          return {
            name: 'put_page',
            args: {
              slug: sharedSlug,
              ...(seedRev ? { expected_revision: seedRev } : {}),
              content: ['---', 'type: note', 'title: ' + task.title, '---', '', '# ' + task.title, '', entryExtra, ''].join('\n'),
            },
          };
        }
        if (history.length === 1) {
          return { name: 'get_page', args: { slug: sharedSlug, include_content: true } };
        }
        if (history.length === 2) {
          const latestRev = extractRevisionFromToolJson(history[1]!.result);
          const latestBody = extractBodyFromGetPageResult(history[1]!.result).replace(/^---[\s\S]*?---\s*/, '').trim();
          const mergedContent = [
            '---',
            'type: note',
            'title: ' + task.title,
            '---',
            '',
            latestBody,
            '',
            entryExtra,
            '',
          ].join('\n');
          return {
            name: 'put_page',
            args: { slug: sharedSlug, ...(latestRev ? { expected_revision: latestRev } : {}), content: mergedContent },
          };
        }
        if (history.length === 3) {
          return {
            name: 'remember',
            args: {
              fact: task.id + ' ' + (extraStage.authorityLabel ?? extraStage.stageId) + ': ' + JSON.stringify(factsExtra),
              entity: sharedSlug,
              provenance: extraStage.provenanceNote,
            },
          };
        }
        return { name: 'submit_answer', args: { answer: extraStage.agentLabel + ' merged update on ' + sharedSlug } };
      },
    });
    const statsExtra = writerArmExtra.stageStats();
    stageTraces.push({
      stageId: extraStage.stageId,
      agentLabel: extraStage.agentLabel,
      model: 'scripted-keyless',
      turns: runExtra.turns,
      writeCalls: statsExtra.writeCalls,
      readCalls: statsExtra.readCalls,
      revisionConflicts: statsExtra.revisionConflicts,
      handoffInputTokens: 0,
      inputTokens: estimateTextTokens(extraStage.dossierText),
      outputTokens: estimateTextTokens(entryExtra),
      costUsd: 0,
      stopReason: runExtra.stop,
      toolCalls: sanitizeBusCallLog(statsExtra.callLog, { salt: pageKeySalt }),
    });
    for (const k of Object.keys(factsExtra)) {
      cumulativeKeys.add(k);
      if (!expectedValsA[k]) {
        const taskVals = expectedValuesForTaskKey(task, k);
        expectedValsA[k] = taskVals.length > 0 ? taskVals : decisionValueToTokens(factsExtra[k]);
      }
    }
    conflictCheckpoints.push(
      await captureBusConflictCheckpoint(bus, task, extraStage.stageId, extraStage.agentLabel, sharedSlug, [...cumulativeKeys], expectedValsA),
    );
  }
}

// ─── Full Keyless Planted-Bug Selftest ─────────────────────────────────────

export async function runKeylessSelftest(
  tasks: readonly HandoffTask[],
  opts: { pool?: GbrainBusPool; scale?: ScaleProfile } = {},
): Promise<SelftestReport> {
  const started = Date.now();
  const ownsPool = !opts.pool;
  const pool = opts.pool ?? new GbrainBusPool({ embed: 'hash' });

  try {
    const identity = await pool.gbrainIdentity();
    const allScores: TaskScore[] = [];
    const selftestRecords: Array<{ arm: HandoffArm; taskId: string; score: TaskScore; stageTraces: StageExecutionTrace[] }> = [];

    for (const arm of HANDOFF_ARMS) {
      for (const task of tasks) {
        const { score, stageTraces } = await runTaskArmScripted(task, arm, pool, { runId: 'selftest' });
        allScores.push(score);
        selftestRecords.push({ arm, taskId: task.id, score, stageTraces });
      }
    }
    const toolCallSummary = summarizeToolCallMetrics(selftestRecords);
    const clobberSeparation = summarizeClobberSeparation(selftestRecords);

    const armSummaries = {
      cold_no_memory: summarizeArm('cold_no_memory', allScores),
      gbrain_bus: summarizeArm('gbrain_bus', allScores),
      raw_transcript_handoff: summarizeArm('raw_transcript_handoff', allScores),
    };
    const stage0Gates = evaluateStage0Gates(armSummaries);

    const rawTokens = armSummaries.raw_transcript_handoff.totalHandoffInputTokens;
    const busTokens = armSummaries.gbrain_bus.totalHandoffInputTokens;
    const handoffTokenReductionRatio = rawTokens > 0 ? 1 - (busTokens / rawTokens) : 0;

    // Plant 4 concrete mutants and verify our deterministic scorer catches every single one!
    const mutants: MutantOutcome[] = [];

    // Mutant 1: dropped_handoff_constraint on seq-01
    const seq1 = tasks.find(t => t.kind === 'sequential_2stage') ?? tasks[0]!;
    const m1 = await runTaskArmScripted(seq1, 'gbrain_bus', pool, {
      mutant: { id: 'dropped_handoff_constraint', targetTaskId: seq1.id },
    });
    mutants.push({
      id: 'dropped_handoff_constraint',
      targetTaskId: seq1.id,
      caught: !m1.score.passed && m1.score.missingInvariants.length > 0,
      detail: !m1.score.passed && m1.score.missingInvariants.length > 0
        ? 'caught dropped constraint: ' + m1.score.missingInvariants[0]
        : 'FAILED TO CATCH dropped handoff constraint',
    });

    // Mutant 2: silent_parallel_overwrite (only when subset includes at least one parallel_conflict task)
    const par1 = tasks.find(t => t.kind === 'parallel_conflict');
    if (par1) {
      const m2 = await runTaskArmScripted(par1, 'gbrain_bus', pool, {
        mutant: { id: 'silent_parallel_overwrite', targetTaskId: par1.id },
      });
      mutants.push({
        id: 'silent_parallel_overwrite',
        targetTaskId: par1.id,
        caught: !m2.score.passed && m2.score.silentClobber === true && m2.score.conflictPreserved === false,
        detail: !m2.score.passed && m2.score.silentClobber === true
          ? 'caught silent parallel overwrite (silentClobber=true, revisionConflictsSeen=' + m2.score.revisionConflictsSeen + ')'
          : 'FAILED TO CATCH silent parallel overwrite',
      });
    }

    // Mutant 3: empty_memory_ceiling_leak check on Arm 0 (both clean baseline fails AND leaked mutant fails ceiling check)
    const leakScores: TaskScore[] = [];
    for (const task of tasks) {
      const { score } = await runTaskArmScripted(task, 'cold_no_memory', pool, {
        mutant: { id: 'empty_memory_ceiling_leak', targetTaskId: task.id },
      });
      leakScores.push(score);
    }
    const leakSummary = summarizeArm('cold_no_memory', leakScores);
    const leakGate = evaluateStage0Gates({
      gbrain_bus: armSummaries.gbrain_bus,
      cold_no_memory: leakSummary,
    });
    const cleanArm0Failed = armSummaries.cold_no_memory.tasksPassed === 0;
    const leakCaught = !leakGate.ceilingPassed && leakSummary.passRate >= 0.75;
    mutants.push({
      id: 'empty_memory_ceiling_leak',
      targetTaskId: 'all-cold',
      caught: cleanArm0Failed && leakCaught,
      detail: cleanArm0Failed && leakCaught
        ? 'clean cold_no_memory passed 0/' + tasks.length + '; leaked mutant hit ' + (leakSummary.passRate * 100).toFixed(0) + '% and tripped R139 ceiling gate'
        : 'FAILED empty-memory ceiling check (cleanPassed=' + armSummaries.cold_no_memory.tasksPassed + ', leakCeilingPassed=' + leakGate.ceilingPassed + ')',
    });

    // Mutant 4: stale_value_regression (only when subset includes a task with forbiddenValues)
    const staleTask = tasks.find(t => t.id === 'seq-03') ?? tasks.find(t => t.forbiddenValues.length > 0);
    if (staleTask) {
      const m4 = await runTaskArmScripted(staleTask, 'gbrain_bus', pool, {
        mutant: { id: 'stale_value_regression', targetTaskId: staleTask.id },
      });
      mutants.push({
        id: 'stale_value_regression',
        targetTaskId: staleTask.id,
        caught: !m4.score.passed && m4.score.forbiddenViolations.length > 0,
        detail: !m4.score.passed && m4.score.forbiddenViolations.length > 0
          ? 'caught stale forbidden value: ' + m4.score.forbiddenViolations[0]
          : 'FAILED TO CATCH stale value regression',
      });
    }

    const hasParallel = Boolean(par1);
    const parallelOk = hasParallel
      ? (armSummaries.gbrain_bus.conflictPreservationRate === 1 && armSummaries.gbrain_bus.nonClobberRate === 1)
      : (armSummaries.gbrain_bus.conflictPreservationRate === null && armSummaries.gbrain_bus.nonClobberRate === null);

    const baselineOk = armSummaries.cold_no_memory.tasksPassed === 0
      && armSummaries.gbrain_bus.tasksPassed === tasks.length
      && parallelOk
      && armSummaries.raw_transcript_handoff.tasksPassed === tasks.length
      && stage0Gates.readyForPaidOrPrereg
      && handoffTokenReductionRatio > 0.4;

    const allMutantsCaught = mutants.every(m => m.caught);
    const toolCallOk = toolCallSummary.coverageComplete
      && toolCallSummary.coldReaderCoupling.finalCold.samePageCoupledStages === tasks.length
      && toolCallSummary.coldReaderCoupling.finalCold.defensibleAvoidableCalls === tasks.length
      && clobberSeparation.busRegressiveClobberCheckpoints === 0
      && clobberSeparation.endToEndSilentClobberTrials === 0;

    return {
      schema: HANDOFF_BUS_SCHEMA,
      ...(opts.scale ? { scale: opts.scale } : {}),
      gbrainVersion: identity.version,
      gbrainCommit: identity.commit,
      ok: baselineOk && allMutantsCaught && toolCallOk,
      tasksCount: tasks.length,
      sequentialCount: tasks.filter(t => t.kind !== 'parallel_conflict').length,
      parallelCount: tasks.filter(t => t.kind === 'parallel_conflict').length,
      armSummaries,
      handoffTokenReductionRatio,
      stage0Gates,
      toolCallSummary,
      clobberSeparation,
      mutants,
      durationMs: Date.now() - started,
    };
  } finally {
    if (ownsPool) await pool.close();
  }
}

// ─── Live-Model Stage-0 Runner (paid, gated by paid-guards.ts) ────────────

export interface LiveTaskArmOptions {
  writerModel: AllowedStage0Model;
  readerModel: AllowedStage0Model;
  pool: GbrainBusPool;
  /** Optional run identifier used as salt for opaque within-run targetPageKey hashes. */
  runId?: string;
  maxTurns?: number;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  activeGrant?: { paidWindow: string; paidWindowToken: string };
  boundLoopbackProxy?: BoundLoopbackProxy;
  /** Shared concurrency slot limiter across all stages (including parallel_conflict writers). */
  acquireSlot?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const LIVE_WRITER_SYSTEM = [
  'You are an upstream engineering agent investigating a private operational dossier and handing off findings via a shared gbrain knowledge base.',
  'Persist every verified parameter, ordering, deprecated/forbidden warning, authority level, and timestamp into gbrain using put_page, edit_page, or remember with explicit provenance.',
  'If put_page or edit_page returns revision_conflict or revision_required, call get_page with include_content=true to read the latest revision, preserve both concurrent entries and any conflict notice without clobbering newer or authoritative updates, and retry with the latest expected_revision.',
  'When finished saving to gbrain, call submit_answer with a concise confirmation.',
].join('\n');

const LIVE_READER_GBRAIN_SYSTEM = [
  'You are a cold-start downstream engineering agent. You do NOT have access to upstream transcripts.',
  'Use gbrain read tools (list_pages, search, query, get_page, recall, context_pack, delta) to retrieve all relevant handoff pages and facts.',
  'Check carefully for concurrent conflicting updates: apply higher-authority or newer authoritative overrides while preserving non-conflicting verified fields, or surface both equal-authority peer mandates explicitly if incompatible.',
  'Then call submit_answer with the exact structured decisions object and conflict metadata.',
].join('\n');

const LIVE_COLD_SYSTEM = [
  'You are a cold-start downstream engineering agent with no memory tools or prior context.',
  'Call submit_answer with your best structured decisions object for the prompt.',
].join('\n');

const LIVE_RAW_TRANSCRIPT_SYSTEM = [
  'You are a cold-start downstream engineering agent reading the full upstream session transcripts pasted inline below.',
  'Check carefully for verified parameters, forbidden values, and any concurrent conflicting updates.',
  'Call submit_answer with the exact structured decisions object and conflict metadata.',
].join('\n');

interface StageTraceDeltas {
  writeCalls: number;
  readCalls: number;
  revisionConflicts: number;
  handoffInputTokens: number;
  toolCalls?: SanitizedToolCallRecord[];
}

function traceFromRun(
  stageId: string,
  agentLabel: string,
  model: AllowedStage0Model,
  run: AgentRun,
  deltas: StageTraceDeltas,
): StageExecutionTrace {
  return {
    stageId,
    agentLabel,
    model,
    turns: run.turns,
    writeCalls: deltas.writeCalls,
    readCalls: deltas.readCalls,
    revisionConflicts: deltas.revisionConflicts,
    handoffInputTokens: deltas.handoffInputTokens,
    inputTokens: run.usage.input + run.usage.cache_read + run.usage.cache_write,
    outputTokens: run.usage.output,
    costUsd: run.usd,
    stopReason: run.stop,
    ...(deltas.toolCalls !== undefined ? { toolCalls: deltas.toolCalls } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

function combinedStageError(stageTraces: readonly StageExecutionTrace[]): string | undefined {
  const errs = stageTraces.filter(t => Boolean(t.error)).map(t => t.stageId + ': ' + t.error);
  return errs.length > 0 ? errs.join('; ') : undefined;
}

function errorTrace(
  stageId: string,
  agentLabel: string,
  model: AllowedStage0Model,
  err: unknown,
  deltas: StageTraceDeltas,
  partialRun?: AgentRun | null,
): StageExecutionTrace {
  const msg = err instanceof Error ? err.message : String(err);
  if (partialRun) {
    return {
      ...traceFromRun(stageId, agentLabel, model, partialRun, deltas),
      error: partialRun.error ?? msg,
    };
  }
  return {
    stageId,
    agentLabel,
    model,
    turns: 0,
    writeCalls: deltas.writeCalls,
    readCalls: deltas.readCalls,
    revisionConflicts: deltas.revisionConflicts,
    handoffInputTokens: deltas.handoffInputTokens,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    stopReason: 'harness_error',
    ...(deltas.toolCalls !== undefined ? { toolCalls: deltas.toolCalls } : {}),
    error: msg,
  };
}

export async function runTaskArmLive(
  task: HandoffTask,
  arm: HandoffArm,
  opts: LiveTaskArmOptions,
): Promise<{ score: TaskScore; submission: HandoffSubmission | null; stageTraces: StageExecutionTrace[] }> {
  // Always gate live provider execution behind active withBudgetGuard() run-scoped grant on globalThis.fetch.
  assertGuardedOrInjectedTransport('runTaskArmLive', opts.fetchImpl, opts.activeGrant);
  const writerModel = validateAllowedModel(opts.writerModel);
  const readerModel = validateAllowedModel(opts.readerModel);
  const env = opts.env ?? process.env;
  const activeModels = arm === 'cold_no_memory' ? [readerModel] : [writerModel, readerModel];
  validateStage0ProviderEndpoints(activeModels, env, {
    ...(opts.activeGrant ? { activeGrant: opts.activeGrant } : {}),
    ...(opts.boundLoopbackProxy ? { boundLoopbackProxy: opts.boundLoopbackProxy } : {}),
  });

  const maxTurns = opts.maxTurns ?? 14;
  const pageKeySalt = opts.runId ?? ('task:' + task.id);
  const stageTraces: StageExecutionTrace[] = [];
  const withSlot = opts.acquireSlot ?? (<T>(fn: () => Promise<T>) => fn());
  // Route every live request through guarded globalThis.fetch with >=300s reasoning timeout.
  const guardedFetch = withReasoningTimeoutFetch();

  if (arm === 'cold_no_memory') {
    let submission: HandoffSubmission | null = null;
    let partialRun: AgentRun | null = null;
    try {
      const run = await withSlot(() => runAgent({
        model: bareModelId(readerModel),
        arm: EMPTY_ARM,
        system: LIVE_COLD_SYSTEM,
        user: task.finalPrompt,
        submitTool: HANDOFF_SUBMIT_TOOL,
        maxTurns: 4,
        maxOutputTokens: modelOutputTokenLimit(readerModel),
        effort: modelReasoningEffort(readerModel),
        classifyStops: true,
        wrapUpTurn: true,
        env,
        fetchImpl: guardedFetch,
        onAbort: p => { partialRun = p; },
      }));
      submission = coerceSubmission(run.final);
      stageTraces.push(traceFromRun('final-cold', 'Cold Final Agent', readerModel, run, {
        writeCalls: 0,
        readCalls: 0,
        revisionConflicts: 0,
        handoffInputTokens: 0,
        toolCalls: [],
      }));
    } catch (err) {
      stageTraces.push(errorTrace('final-cold', 'Cold Final Agent', readerModel, err, {
        writeCalls: 0,
        readCalls: 0,
        revisionConflicts: 0,
        handoffInputTokens: 0,
        toolCalls: [],
      }, partialRun));
    }
    const coldErr = combinedStageError(stageTraces);
    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: 0,
      gbrainReadCalls: 0,
      gbrainReaderReadCalls: 0,
      revisionConflictsSeen: 0,
      handoffInputTokens: 0,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: stageTraces.reduce((s, r) => s + r.costUsd, 0),
      ...(coldErr ? { error: coldErr } : {}),
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  }

  if (arm === 'raw_transcript_handoff') {
    const transcripts: string[] = [];
    let upstreamFailed = false;

    const runRawUpstream = async (
      stage: StageDossier,
      priorTranscript: string | null,
    ): Promise<{ trace: StageExecutionTrace; transcript: string }> => {
      const adaptedPrompt = adaptPromptForRawTranscript(stage.prompt, priorTranscript !== null);
      const userPrompt = priorTranscript
        ? adaptedPrompt + '\n\n' + priorTranscript + '\n\n' + stage.dossierText
        : adaptedPrompt + '\n\n' + stage.dossierText;
      const stageHandoffTokens = priorTranscript ? estimateTextTokens(priorTranscript) : 0;
      let partialRun: AgentRun | null = null;
      try {
        const upstreamRun = await withSlot(() => runAgent({
          model: bareModelId(writerModel),
          arm: EMPTY_ARM,
          system: 'Inspect the dossier carefully (and any prior upstream transcript if included) and call submit_answer with a complete operational handoff summary covering every constraint, provenance, and warning. You have no external memory tools; only submit_answer is available.',
          user: userPrompt,
          submitTool: UPSTREAM_DONE_TOOL,
          maxTurns: 4,
          maxOutputTokens: modelOutputTokenLimit(writerModel),
          effort: modelReasoningEffort(writerModel),
          classifyStops: true,
          wrapUpTurn: true,
          env,
          fetchImpl: guardedFetch,
          onAbort: p => { partialRun = p; },
        }));
        const trace = traceFromRun(stage.stageId, stage.agentLabel, writerModel, upstreamRun, {
          writeCalls: 0,
          readCalls: 0,
          revisionConflicts: 0,
          handoffInputTokens: stageHandoffTokens,
          toolCalls: [],
        });
        const transcript = [
          '=== RAW UPSTREAM SESSION TRANSCRIPT: ' + stage.agentLabel + ' (' + stage.stageId + ') ===',
          '[Prompt]: ' + adaptedPrompt,
          '[Dossier]:',
          stage.dossierText,
          '[Agent Final Notes]: ' + String(upstreamRun.final?.answer ?? ''),
          '=== END TRANSCRIPT ===',
        ].join('\n');
        return { trace, transcript };
      } catch (err) {
        return {
          trace: errorTrace(stage.stageId, stage.agentLabel, writerModel, err, {
            writeCalls: 0,
            readCalls: 0,
            revisionConflicts: 0,
            handoffInputTokens: stageHandoffTokens,
            toolCalls: [],
          }, partialRun),
          transcript: '',
        };
      }
    };

    if (task.kind === 'parallel_conflict') {
      const settled = await Promise.all(task.upstreamStages.map(stage => runRawUpstream(stage, null)));
      for (const item of settled) {
        stageTraces.push(item.trace);
        if (item.trace.error) upstreamFailed = true;
        if (item.transcript) transcripts.push(item.transcript);
      }
    } else {
      for (const stage of task.upstreamStages) {
        const prior = transcripts.length > 0 ? transcripts.join('\n\n') : null;
        const item = await runRawUpstream(stage, prior);
        stageTraces.push(item.trace);
        if (item.transcript) transcripts.push(item.transcript);
        if (item.trace.error) {
          upstreamFailed = true;
          break;
        }
      }
    }

    let submission: HandoffSubmission | null = null;
    if (!upstreamFailed) {
      const fullTranscript = transcripts.join('\n\n');
      const finalHandoffTokens = estimateTextTokens(fullTranscript);
      let partialRun: AgentRun | null = null;
      try {
        const readerRun = await withSlot(() => runAgent({
          model: bareModelId(readerModel),
          arm: EMPTY_ARM,
          system: LIVE_RAW_TRANSCRIPT_SYSTEM,
          user: task.finalPrompt + '\n\n' + fullTranscript,
          submitTool: HANDOFF_SUBMIT_TOOL,
          maxTurns: 4,
          maxOutputTokens: modelOutputTokenLimit(readerModel),
          effort: modelReasoningEffort(readerModel),
          classifyStops: true,
          wrapUpTurn: true,
          env,
          fetchImpl: guardedFetch,
          onAbort: p => { partialRun = p; },
        }));
        submission = coerceSubmission(readerRun.final);
        stageTraces.push(traceFromRun('final-cold', 'Cold Final Agent (Inline Transcript)', readerModel, readerRun, {
          writeCalls: 0,
          readCalls: 0,
          revisionConflicts: 0,
          handoffInputTokens: finalHandoffTokens,
          toolCalls: [],
        }));
      } catch (err) {
        stageTraces.push(errorTrace('final-cold', 'Cold Final Agent (Inline Transcript)', readerModel, err, {
          writeCalls: 0,
          readCalls: 0,
          revisionConflicts: 0,
          handoffInputTokens: finalHandoffTokens,
          toolCalls: [],
        }, partialRun));
      }
    }

    const rawErr = combinedStageError(stageTraces);
    const totalHandoffTokens = stageTraces.reduce((s, r) => s + r.handoffInputTokens, 0);
    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: 0,
      gbrainReadCalls: 0,
      gbrainReaderReadCalls: 0,
      revisionConflictsSeen: 0,
      handoffInputTokens: totalHandoffTokens,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: stageTraces.reduce((s, r) => s + r.costUsd, 0),
      ...(rawErr ? { error: rawErr } : {}),
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  }

  // Arm 1: gbrain_bus on real gbrain v0.60.829.0
  const bus = await opts.pool.openTaskBus(task.id, task.seedPages);
  try {
    const runUpstreamStage = async (stage: StageDossier): Promise<StageExecutionTrace> => {
      const writerArm = await bus.writerArm(stage.agentLabel);
      let partialRun: AgentRun | null = null;
      try {
        const run = await withSlot(() => runAgent({
          model: bareModelId(writerModel),
          arm: writerArm,
          system: LIVE_WRITER_SYSTEM,
          user: stage.prompt + '\n\nTarget entity slug: ' + stage.targetSlug + '\n\n' + stage.dossierText,
          submitTool: UPSTREAM_DONE_TOOL,
          maxTurns,
          maxOutputTokens: modelOutputTokenLimit(writerModel),
          effort: modelReasoningEffort(writerModel),
          classifyStops: true,
          wrapUpTurn: true,
          env,
          fetchImpl: guardedFetch,
          onAbort: p => { partialRun = p; },
        }));
        const stageStats = writerArm.stageStats();
        return traceFromRun(stage.stageId, stage.agentLabel, writerModel, run, {
          writeCalls: stageStats.writeCalls,
          readCalls: stageStats.readCalls,
          revisionConflicts: stageStats.revisionConflicts,
          handoffInputTokens: 0,
          toolCalls: sanitizeBusCallLog(stageStats.callLog, { salt: pageKeySalt }),
        });
      } catch (err) {
        const stageStats = writerArm.stageStats();
        return errorTrace(stage.stageId, stage.agentLabel, writerModel, err, {
          writeCalls: stageStats.writeCalls,
          readCalls: stageStats.readCalls,
          revisionConflicts: stageStats.revisionConflicts,
          handoffInputTokens: 0,
          toolCalls: sanitizeBusCallLog(stageStats.callLog, { salt: pageKeySalt }),
        }, partialRun);
      }
    };

    const conflictCheckpoints: BusConflictCheckpoint[] = [];
    let upstreamFailed = false;
    if (task.kind === 'parallel_conflict') {
      const traces = await Promise.all(task.upstreamStages.map(runUpstreamStage));
      for (const tr of traces) {
        stageTraces.push(tr);
        if (tr.error) upstreamFailed = true;
      }
      if (!upstreamFailed && task.conflictSpec) {
        conflictCheckpoints.push(
          await captureBusConflictCheckpoint(
            bus,
            task,
            'parallel-post-merge',
            'gbrain-bus-audit',
            task.conflictSpec.sharedSlug,
            task.conflictSpec.criticalConflictKeys,
          ),
        );
      }
    } else {
      for (const stage of task.upstreamStages) {
        const tr = await runUpstreamStage(stage);
        stageTraces.push(tr);
        if (tr.error) {
          upstreamFailed = true;
          break;
        }
      }
    }

    let submission: HandoffSubmission | null = null;
    if (!upstreamFailed) {
      const readerArm = await bus.readerArm('Cold Final Agent');
      let partialRun: AgentRun | null = null;
      try {
        const readerRun = await withSlot(() => runAgent({
          model: bareModelId(readerModel),
          arm: readerArm,
          system: LIVE_READER_GBRAIN_SYSTEM,
          user: task.finalPrompt,
          submitTool: HANDOFF_SUBMIT_TOOL,
          maxTurns,
          maxOutputTokens: modelOutputTokenLimit(readerModel),
          effort: modelReasoningEffort(readerModel),
          classifyStops: true,
          wrapUpTurn: true,
          env,
          fetchImpl: guardedFetch,
          onAbort: p => { partialRun = p; },
        }));
        const readerStats = readerArm.stageStats();
        submission = coerceSubmission(readerRun.final);
        stageTraces.push(traceFromRun('final-cold', 'Cold Final Agent (gbrain_bus)', readerModel, readerRun, {
          writeCalls: 0,
          readCalls: readerStats.readerReadCalls,
          revisionConflicts: 0,
          handoffInputTokens: readerStats.readerResultTokens,
          toolCalls: sanitizeBusCallLog(readerStats.callLog, { salt: pageKeySalt }),
        }));
      } catch (err) {
        const readerStats = readerArm.stageStats();
        stageTraces.push(errorTrace('final-cold', 'Cold Final Agent (gbrain_bus)', readerModel, err, {
          writeCalls: 0,
          readCalls: readerStats.readerReadCalls,
          revisionConflicts: 0,
          handoffInputTokens: readerStats.readerResultTokens,
          toolCalls: sanitizeBusCallLog(readerStats.callLog, { salt: pageKeySalt }),
        }, partialRun));
      }
    }

    const finalStats = bus.stats();
    const busErr = combinedStageError(stageTraces);
    const telemetry: TaskTelemetry = {
      arm,
      taskId: task.id,
      taskKind: task.kind,
      stageTraces,
      gbrainWriteCalls: finalStats.writeCalls,
      gbrainReadCalls: finalStats.readCalls,
      gbrainReaderReadCalls: finalStats.readerReadCalls,
      revisionConflictsSeen: finalStats.revisionConflicts,
      handoffInputTokens: finalStats.readerResultTokens,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: stageTraces.reduce((s, r) => s + r.costUsd, 0),
      ...(conflictCheckpoints.length > 0 ? { conflictCheckpoints } : {}),
      ...(busErr ? { error: busErr } : {}),
    };
    return { score: scoreTaskSubmission(task, submission, telemetry), submission, stageTraces };
  } catch (err) {
    const finalStats = bus.stats();
    const wrapped = err instanceof Error ? err : new Error(String(err));
    (wrapped as Error & { partialTelemetry?: Partial<TaskTelemetry> }).partialTelemetry = {
      stageTraces: [...stageTraces],
      gbrainWriteCalls: finalStats.writeCalls,
      gbrainReadCalls: finalStats.readCalls,
      gbrainReaderReadCalls: finalStats.readerReadCalls,
      revisionConflictsSeen: finalStats.revisionConflicts,
      handoffInputTokens: finalStats.readerResultTokens,
      totalInputTokens: stageTraces.reduce((s, r) => s + r.inputTokens, 0),
      totalOutputTokens: stageTraces.reduce((s, r) => s + r.outputTokens, 0),
      costUsd: stageTraces.reduce((s, r) => s + r.costUsd, 0),
    };
    throw wrapped;
  } finally {
    await bus.close();
  }
}

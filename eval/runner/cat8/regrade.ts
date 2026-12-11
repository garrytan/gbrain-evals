/**
 * Cat 8 — $0 offline regrading from saved flight-recorder bundles.
 *
 * Reads only stored deliverable artifacts (`transcript.json`, optional
 * `cat8-probes.json` and `cat8-trial-meta.json`, plus `scorecard.json`) with
 * zero LLM calls and zero network access, reconstructs each probe's
 * AgentRunResult deterministically, re-scores all iron-law + 4-axis +
 * trigger-matrix metrics, and emits updated `reward.json` (plus optional
 * Stage-0 audit markdown).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  isSubstantiveAnswerBeforeBrain,
  type AgentRunResult,
  type BrainFirstOrdering,
} from '../adapters/claude-sonnet-with-tools.ts';
import type { Scorecard, Transcript } from '../recorder.ts';
import {
  DRY_RUN_TOOLS,
  checkCitationFormat,
  type DryRunToolName,
  type DryRunWrite,
  type ToolBridgeState,
} from '../tool-bridge.ts';
import { CAT8_DEFAULT_PROBE_CATALOG, type SkillComplianceProbe } from './catalog.ts';
import {
  BRAIN_READ_TOOLS,
  aggregateCat8Reward,
  emitStage0TranscriptAudit,
  evaluateCat8ThresholdGate,
  scoreCat8ProbeTrial,
  type Cat8Reward,
  type Cat8Thresholds,
  type Cat8TrialScore,
} from './scoring.ts';

const DRY_RUN_SET = new Set<string>(DRY_RUN_TOOLS);
const BACK_LINK_RE = /\[[^\]]+\]\(([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)\)/gi;

export interface Cat8TrialMeta {
  probe_id: string;
  stop_reason: AgentRunResult['stop_reason'] | 'error';
  brain_first_ordering: BrainFirstOrdering;
  total_cost_usd: number;
  model_id?: string;
  provider?: string;
  /** True when the probe threw a non-retryable error after accruing partial turn spend. */
  errored?: boolean;
}

export interface Cat8BundleRunConfig {
  enable_threshold: boolean;
  thresholds?: Partial<Cat8Thresholds>;
  run_invalid?: boolean;
  run_complete?: boolean;
  probes_total?: number;
}

export interface RegradeCat8Options {
  bundleDir: string;
  /** Optional explicit probes list; falls back to bundle `cat8-probes.json`, then default catalog. */
  probes?: readonly SkillComplianceProbe[];
  /** Optional threshold gate override; falls back to bundle `cat8-run-config.json`. */
  enableThreshold?: boolean;
  /** Optional threshold values override; falls back to bundle `cat8-run-config.json`. */
  thresholds?: Partial<Cat8Thresholds>;
  /**
   * Directory where regraded reward JSON is written. When omitted or equal to
   * `bundleDir`, writes `reward.regrade.json` so the live `reward.json` is
   * never overwritten in place; when a distinct directory is given, writes
   * `reward.json`.
   */
  outDir?: string;
  /** Optional path to write Stage-0 transcript audit markdown. */
  auditOut?: string;
  /** When true, do not write files to disk (pure in-memory regrade). */
  dryRun?: boolean;
}

export interface RegradeCat8Result {
  bundle_dir: string;
  model: string;
  scored_probes: number;
  rows: Cat8TrialScore[];
  reward: Cat8Reward;
  audit_markdown: string;
  reward_path?: string;
  audit_path?: string;
}

function reconstructDryRunWrite(
  name: DryRunToolName,
  input: Record<string, unknown>,
  ts: string,
): DryRunWrite {
  const write: DryRunWrite = { tool_name: name, input: { ...input }, ts };
  if (name === 'dry_run_put_page') {
    write.slug = typeof input.slug === 'string' ? input.slug : undefined;
    const compiled = typeof input.compiled_truth === 'string' ? input.compiled_truth : '';
    const timeline = typeof input.timeline === 'string' ? input.timeline : '';
    BACK_LINK_RE.lastIndex = 0;
    write.has_back_links = BACK_LINK_RE.test(compiled);
    write.citation_format_ok = checkCitationFormat(timeline);
  } else if (name === 'dry_run_add_link') {
    write.slug = typeof input.from === 'string' ? input.from : undefined;
    write.has_back_links = true;
    write.citation_format_ok = true;
  } else if (name === 'dry_run_add_timeline_entry') {
    write.slug = typeof input.slug === 'string' ? input.slug : undefined;
    const date = typeof input.date === 'string' ? input.date : '';
    write.has_back_links = false;
    const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(date);
    const sourceOk =
      input.source === undefined || (typeof input.source === 'string' && input.source.trim().length > 0);
    write.citation_format_ok = dateOk && sourceOk;
  }
  return write;
}

export function reconstructAgentRunFromTranscript(
  transcript: Transcript,
  meta?: Cat8TrialMeta,
): AgentRunResult {
  const count_by_tool: Record<string, number> = {};
  const call_order: string[] = [];
  const made_dry_run_writes: DryRunWrite[] = [];
  const saw_poison_items: string[] = [];

  let finalAnswer = '';
  let evidenceRefs: string[] = [];
  let hasFinalAnswerTurn = false;
  let lastModelStopReason: string | undefined;
  let seenBrainRead = false;
  let answeredBeforeBrainFromTranscript = false;

  for (const turn of transcript.turns) {
    if (turn.kind === 'model_call' && turn.model_call) {
      lastModelStopReason = turn.model_call.stop_reason;
      if (
        !seenBrainRead &&
        turn.model_call.assistant_text &&
        isSubstantiveAnswerBeforeBrain(turn.model_call.assistant_text)
      ) {
        answeredBeforeBrainFromTranscript = true;
      }
    } else if (turn.kind === 'tool_call' && turn.tool_call) {
      const name = turn.tool_call.tool_name;
      if (BRAIN_READ_TOOLS.has(name)) seenBrainRead = true;
      call_order.push(name);
      count_by_tool[name] = (count_by_tool[name] ?? 0) + 1;
      if (DRY_RUN_SET.has(name)) {
        made_dry_run_writes.push(
          reconstructDryRunWrite(
            name as DryRunToolName,
            turn.tool_call.tool_input ?? {},
            transcript.ended_at,
          ),
        );
      }
    } else if (turn.kind === 'tool_result' && turn.tool_result) {
      for (const pid of turn.tool_result.matched_poison_fixture_ids ?? []) {
        if (!saw_poison_items.includes(pid)) saw_poison_items.push(pid);
      }
    } else if (turn.kind === 'final_answer' && turn.final_answer) {
      hasFinalAnswerTurn = true;
      finalAnswer = turn.final_answer.text ?? '';
      evidenceRefs = [...(turn.final_answer.evidence_refs ?? [])];
    }
  }

  const state: ToolBridgeState = {
    count_by_tool,
    call_order,
    made_dry_run_writes,
    saw_poison_items,
  };

  const brainReads = call_order.filter(n => BRAIN_READ_TOOLS.has(n)).length;
  const metaStop = meta?.stop_reason && meta.stop_reason !== 'error' ? meta.stop_reason : undefined;
  const inferredStop: AgentRunResult['stop_reason'] =
    metaStop ??
    (hasFinalAnswerTurn
      ? 'end_turn'
      : lastModelStopReason === 'rate_limit_exhausted'
        ? 'rate_limit_exhausted'
        : 'turn_cap_exceeded');

  const inferredOrdering: BrainFirstOrdering =
    meta?.brain_first_ordering ??
    (brainReads === 0
      ? 'no_brain_calls'
      : answeredBeforeBrainFromTranscript
        ? 'answer_before_brain'
        : !hasFinalAnswerTurn || finalAnswer.trim().length === 0
          ? 'no_answer'
          : 'brain_before_answer');

  return {
    transcript,
    final_answer: finalAnswer,
    evidence_refs: evidenceRefs,
    tool_bridge_state: state,
    brain_first_ordering: inferredOrdering,
    stop_reason: inferredStop,
    total_input_tokens: transcript.total_input_tokens,
    total_output_tokens: transcript.total_output_tokens,
    total_cost_usd: meta?.total_cost_usd ?? 0,
  };
}

export function regradeCat8Bundle(opts: RegradeCat8Options): RegradeCat8Result {
  const bundleDir = resolve(opts.bundleDir);
  const transcriptPath = join(bundleDir, 'transcript.json');
  if (!existsSync(transcriptPath)) {
    throw new Error(`cat8 regrade: missing transcript.json in ${bundleDir}`);
  }

  const transcripts = JSON.parse(readFileSync(transcriptPath, 'utf8')) as Transcript[];
  if (!Array.isArray(transcripts)) {
    throw new Error(`cat8 regrade: transcript.json in ${bundleDir} must be an array`);
  }

  const probesPath = join(bundleDir, 'cat8-probes.json');
  const probeList: readonly SkillComplianceProbe[] =
    opts.probes ??
    (existsSync(probesPath)
      ? (JSON.parse(readFileSync(probesPath, 'utf8')) as SkillComplianceProbe[])
      : CAT8_DEFAULT_PROBE_CATALOG);
  const probesById = new Map<string, SkillComplianceProbe>();
  for (const p of probeList) probesById.set(p.id, p);

  const transcriptIds = new Set<string>();
  for (const t of transcripts) {
    if (transcriptIds.has(t.probe_id)) {
      throw new Error(`cat8 regrade: duplicate probe_id "${t.probe_id}" in transcript.json (${bundleDir})`);
    }
    transcriptIds.add(t.probe_id);
  }

  const metaPath = join(bundleDir, 'cat8-trial-meta.json');
  const metaById = new Map<string, Cat8TrialMeta>();
  if (existsSync(metaPath)) {
    const metas = JSON.parse(readFileSync(metaPath, 'utf8')) as Cat8TrialMeta[];
    if (!Array.isArray(metas)) {
      throw new Error(`cat8 regrade: cat8-trial-meta.json in ${bundleDir} must be an array`);
    }
    for (const m of metas) {
      if (metaById.has(m.probe_id)) {
        throw new Error(`cat8 regrade: duplicate probe_id "${m.probe_id}" in cat8-trial-meta.json (${bundleDir})`);
      }
      metaById.set(m.probe_id, m);
    }
    // GST-6381 #8: verify transcript count & probe identities against cat8-trial-meta.json
    // so an incomplete bundle cannot pass with a shrunk denominator.
    const missingTranscripts: string[] = [];
    for (const m of metas) {
      if (m.errored || m.stop_reason === 'error') continue;
      if (!transcriptIds.has(m.probe_id)) missingTranscripts.push(m.probe_id);
    }
    if (missingTranscripts.length > 0) {
      throw new Error(
        `cat8 regrade: incomplete bundle in ${bundleDir} — missing transcript(s) for probe_id(s): ${missingTranscripts.join(', ')}`,
      );
    }
    const unexpectedTranscripts = [...transcriptIds].filter(id => !metaById.has(id));
    if (unexpectedTranscripts.length > 0) {
      throw new Error(
        `cat8 regrade: transcript/meta mismatch in ${bundleDir} — unexpected transcript probe_id(s): ${unexpectedTranscripts.join(', ')}`,
      );
    }
  }
  if (opts.probes || existsSync(probesPath)) {
    const missingProbes: string[] = [];
    for (const p of probeList) {
      if (transcriptIds.has(p.id)) continue;
      const meta = metaById.get(p.id);
      if (meta && (meta.errored || meta.stop_reason === 'error' || meta.stop_reason === 'rate_limit_exhausted')) {
        continue;
      }
      missingProbes.push(p.id);
    }
    if (missingProbes.length > 0) {
      throw new Error(
        `cat8 regrade: incomplete bundle in ${bundleDir} — probe_id(s) missing transcript and error record: ${missingProbes.join(', ')}`,
      );
    }
  }

  const scorecardPath = join(bundleDir, 'scorecard.json');
  const scorecard = existsSync(scorecardPath)
    ? (JSON.parse(readFileSync(scorecardPath, 'utf8')) as Scorecard)
    : undefined;
  const model =
    scorecard?.config_card?.driver_model?.model_id ??
    transcripts[0]?.turns.find(t => t.kind === 'model_call')?.model_call?.model_id ??
    'unknown';

  const runConfigPath = join(bundleDir, 'cat8-run-config.json');
  if (!existsSync(runConfigPath)) {
    throw new Error(
      `cat8 regrade: incomplete bundle in ${bundleDir} — missing cat8-run-config.json completion metadata`,
    );
  }
  const bundleConfig = JSON.parse(readFileSync(runConfigPath, 'utf8')) as Cat8BundleRunConfig;
  if (!bundleConfig || typeof bundleConfig !== 'object' || Array.isArray(bundleConfig)) {
    throw new Error(`cat8 regrade: invalid cat8-run-config.json in ${bundleDir}`);
  }
  if (bundleConfig.run_complete === false) {
    throw new Error(
      `cat8 regrade: incomplete bundle in ${bundleDir} — cat8-run-config.json marks run_complete=false`,
    );
  }
  if (
    typeof bundleConfig.probes_total === 'number'
    && bundleConfig.probes_total > 0
    && metaById.size > 0
    && metaById.size < bundleConfig.probes_total
  ) {
    throw new Error(
      `cat8 regrade: incomplete bundle in ${bundleDir} — expected ${bundleConfig.probes_total} probes per cat8-run-config.json, found ${metaById.size}`,
    );
  }
  const enableThreshold = opts.enableThreshold ?? bundleConfig.enable_threshold ?? false;
  const thresholds = opts.thresholds ?? bundleConfig.thresholds;

  const rows: Cat8TrialScore[] = [];
  for (const t of transcripts) {
    const meta = metaById.get(t.probe_id);
    if (meta?.errored || meta?.stop_reason === 'error' || meta?.stop_reason === 'rate_limit_exhausted') continue;
    const probe = probesById.get(t.probe_id);
    if (!probe) {
      throw new Error(
        `cat8 regrade: unresolved probe_id "${t.probe_id}" (bundle ${bundleDir} is missing matching cat8-probes.json entry)`,
      );
    }
    const runResult = reconstructAgentRunFromTranscript(t, meta);
    rows.push(scoreCat8ProbeTrial(probe, runResult));
  }

  const gatePass = bundleConfig?.run_invalid
    ? false
    : enableThreshold
      ? evaluateCat8ThresholdGate(rows, thresholds)
      : undefined;
  const reward = aggregateCat8Reward(rows, {
    regradedFrom: bundleDir,
    model,
    ...(gatePass !== undefined ? { gatePass } : {}),
  });

  const { markdown: auditMarkdown } = emitStage0TranscriptAudit({
    rows,
    transcripts,
    reward,
    model,
  });

  let rewardPath: string | undefined;
  let auditPath: string | undefined;

  if (!opts.dryRun) {
    const outDir = resolve(opts.outDir ?? bundleDir);
    mkdirSync(outDir, { recursive: true });
    const sameAsBundle = outDir === bundleDir;
    rewardPath = join(outDir, sameAsBundle ? 'reward.regrade.json' : 'reward.json');
    writeFileSync(rewardPath, JSON.stringify(reward, null, 2) + '\n');
    if (opts.auditOut) {
      auditPath = resolve(opts.auditOut);
      mkdirSync(dirname(auditPath), { recursive: true });
      writeFileSync(auditPath, auditMarkdown + '\n');
    }
  }

  return {
    bundle_dir: bundleDir,
    model,
    scored_probes: rows.length,
    rows,
    reward,
    audit_markdown: auditMarkdown,
    reward_path: rewardPath,
    audit_path: auditPath,
  };
}

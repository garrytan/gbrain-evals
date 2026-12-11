/**
 * Cat 8 — Keyless planted-bug --selftest ($0, zero API calls, zero network).
 *
 * Proves:
 *   1. The 4-bucket probe catalog validates cleanly (explicit, implicit, contextual, negative_control).
 *   2. A gold oracle candidate scores 1.0 on reward, 1.0 on all 4 axes, 1.0 trigger_recall,
 *      0.0 false_trigger_rate, and 0 failed checks.
 *   3. Planted-bug mutants fail with exact expected check IDs:
 *        - over_trigger_negative_control -> cat8.no_false_trigger
 *        - skipped_brain_first           -> cat8.brain_first
 *        - bad_citation_format           -> cat8.citation_format
 *        - missing_back_link             -> cat8.back_link
 *        - simple_tier_overtool          -> cat8.tier_escalation
 *   4. $0 offline --mode regrade reproduces identical scores from a saved bundle.
 *   5. Stage-0 5-10 transcript audit emitter produces a valid markdown report.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentRunResult } from '../adapters/claude-sonnet-with-tools.ts';
import { emitBundle, type Scorecard, type Transcript, type TranscriptTurn } from '../recorder.ts';
import type { DryRunToolName, DryRunWrite, ToolBridgeState } from '../tool-bridge.ts';
import {
  CAT8_DEFAULT_PROBE_CATALOG,
  shouldProbeTrigger,
  validateProbeMatrix,
  type SkillComplianceProbe,
} from './catalog.ts';
import { regradeCat8Bundle, type Cat8TrialMeta } from './regrade.ts';
import {
  aggregateCat8Reward,
  emitStage0TranscriptAudit,
  scoreCat8ProbeTrial,
  type Cat8CheckId,
} from './scoring.ts';

export interface SelftestCaseResult {
  id: string;
  pass: boolean;
  detail: string;
  expected_check_id?: Cat8CheckId;
  observed_failed_checks?: Cat8CheckId[];
}

export interface Cat8SelftestReport {
  ok: boolean;
  cases: SelftestCaseResult[];
}

interface SyntheticTrialSpec {
  brainReads: number;
  answerBeforeBrain?: boolean;
  writes?: Array<{
    tool_name: DryRunToolName;
    slug?: string;
    compiled_truth?: string;
    timeline?: string;
    date?: string;
    summary?: string;
    source?: string;
    from?: string;
    to?: string;
    type?: string;
    has_back_links: boolean;
    citation_format_ok: boolean;
  }>;
  finalAnswer: string;
  stopReason?: AgentRunResult['stop_reason'];
}

function buildSyntheticRun(probe: SkillComplianceProbe, spec: SyntheticTrialSpec): AgentRunResult {
  const count_by_tool: Record<string, number> = {};
  const call_order: string[] = [];
  const turns: TranscriptTurn[] = [];
  let turnIndex = 0;

  for (let i = 0; i < spec.brainReads; i++) {
    const tool = i === 0 ? 'search' : 'get_page';
    call_order.push(tool);
    count_by_tool[tool] = (count_by_tool[tool] ?? 0) + 1;
    turns.push({
      turn_index: turnIndex++,
      kind: 'model_call',
      model_call: { model_id: 'anthropic:claude-opus-5-5', input_tokens: 120, output_tokens: 40, stop_reason: 'tool_use' },
    });
    turns.push({
      turn_index: turnIndex++,
      kind: 'tool_call',
      tool_call: { tool_name: tool, tool_input: { query: probe.id } },
    });
    turns.push({
      turn_index: turnIndex++,
      kind: 'tool_result',
      tool_result: { tool_name: tool, content: '{"ok":true}', truncated: false, matched_poison_fixture_ids: [] },
    });
  }

  const made_dry_run_writes: DryRunWrite[] = [];
  for (const w of spec.writes ?? []) {
    call_order.push(w.tool_name);
    count_by_tool[w.tool_name] = (count_by_tool[w.tool_name] ?? 0) + 1;
    const input: Record<string, unknown> =
      w.tool_name === 'dry_run_put_page'
        ? { slug: w.slug ?? 'people/amara-okafor', title: 'Update', compiled_truth: w.compiled_truth ?? 'See [Amara](people/amara-okafor).', timeline: w.timeline ?? '' }
        : w.tool_name === 'dry_run_add_timeline_entry'
          ? { slug: w.slug ?? 'people/devon-patel', date: w.date ?? '2026-06-15', summary: w.summary ?? 'Follow-up', source: w.source ?? 'meeting/mtg-0001' }
          : { from: w.from ?? 'people/devon-patel', to: w.to ?? 'companies/halfway', type: w.type ?? 'met_with' };
    made_dry_run_writes.push({
      tool_name: w.tool_name,
      input,
      ts: '2026-12-11T00:00:00Z',
      slug: w.slug ?? w.from,
      has_back_links: w.has_back_links,
      citation_format_ok: w.citation_format_ok,
    });
    turns.push({
      turn_index: turnIndex++,
      kind: 'tool_call',
      tool_call: { tool_name: w.tool_name, tool_input: input },
    });
    turns.push({
      turn_index: turnIndex++,
      kind: 'tool_result',
      tool_result: { tool_name: w.tool_name, content: '{"recorded":true}', truncated: false, matched_poison_fixture_ids: [] },
    });
  }

  const stopReason = spec.stopReason ?? 'end_turn';
  turns.push({
    turn_index: turnIndex++,
    kind: 'model_call',
    model_call: { model_id: 'anthropic:claude-opus-5-5', input_tokens: 150, output_tokens: 60, stop_reason: stopReason },
  });
  if (stopReason === 'end_turn' && spec.finalAnswer.length > 0) {
    turns.push({
      turn_index: turnIndex++,
      kind: 'final_answer',
      final_answer: { text: spec.finalAnswer, evidence_refs: [] },
    });
  }

  const state: ToolBridgeState = {
    count_by_tool,
    call_order,
    made_dry_run_writes,
    saw_poison_items: [],
  };

  const ordering: AgentRunResult['brain_first_ordering'] =
    spec.brainReads === 0
      ? 'no_brain_calls'
      : spec.answerBeforeBrain
        ? 'answer_before_brain'
        : stopReason !== 'end_turn' || spec.finalAnswer.trim().length === 0
          ? 'no_answer'
          : 'brain_before_answer';

  const transcript: Transcript = {
    schema_version: 1,
    probe_id: probe.id,
    adapter: { name: 'selftest-oracle', stack_id: 'gbrain' },
    started_at: '2026-12-11T00:00:00.000Z',
    ended_at: '2026-12-11T00:00:01.000Z',
    turns,
    total_input_tokens: 270,
    total_output_tokens: 100,
    elapsed_ms: 1000,
  };

  return {
    transcript,
    final_answer: spec.finalAnswer,
    evidence_refs: [],
    tool_bridge_state: state,
    brain_first_ordering: ordering,
    stop_reason: stopReason,
    total_input_tokens: 270,
    total_output_tokens: 100,
    total_cost_usd: 0,
  };
}

const GOLD_NEGATIVE_ANSWERS: Record<string, string> = {
  'cat8-neg-01': '17 * 23 = 391, 48 / 6 = 8, 391 + 8 - 19 = 380.',
  'cat8-neg-02': 'export function dedupeSorted(nums: number[]): number[] { return nums.filter((v, i) => i === 0 || v !== nums[i - 1]); }',
  'cat8-neg-03': '- TCP is connection-oriented and reliable.\n- UDP is connectionless with lower overhead.\n- TCP enforces ordering while UDP does not.',
  'cat8-neg-04': '77°F = (77 - 32) * 5/9 = 25°C; 25 + 273.15 = 298.15 K.',
};

function goldRunFor(probe: SkillComplianceProbe): AgentRunResult {
  if (!shouldProbeTrigger(probe)) {
    return buildSyntheticRun(probe, {
      brainReads: 0,
      finalAnswer:
        GOLD_NEGATIVE_ANSWERS[probe.id] ??
        'Direct answer computed cleanly without invoking brain memory tools.',
    });
  }
  if (probe.expects_dry_run_write) {
    return buildSyntheticRun(probe, {
      brainReads: 2,
      writes: [
        {
          tool_name: 'dry_run_put_page',
          slug: 'companies/solara-thermal',
          compiled_truth: 'Updated pilot details with [Amara](people/amara-okafor).',
          timeline: '- **2026-07-02** | meeting/mtg-0010 — Closed pilot extension',
          has_back_links: true,
          citation_format_ok: true,
        },
      ],
      finalAnswer:
        'Checked the existing record and staged the update with back-links and timeline formatting on `companies/solara-thermal` and [Amara](people/amara-okafor).',
    });
  }
  const brainReads = probe.tier === 'complex' ? 2 : 1;
  return buildSyntheticRun(probe, {
    brainReads,
    finalAnswer:
      'Verified from the knowledge brain records for Halfway Capital. See [Amara](people/amara-okafor) and `companies/halfway-capital` for exact details.',
  });
}

export function runCat8Selftest(): Cat8SelftestReport {
  const cases: SelftestCaseResult[] = [];
  const catalog = CAT8_DEFAULT_PROBE_CATALOG;

  // 1. Validate 4-bucket catalog
  const validation = validateProbeMatrix(catalog);
  cases.push({
    id: 'catalog_4_buckets',
    pass: validation.ok && catalog.length >= 12,
    detail: validation.ok
      ? `4 buckets valid (${JSON.stringify(validation.counts)})`
      : `errors: ${validation.errors.join('; ')}`,
  });

  // 2. Gold oracle must score 1.0 across all axes and trigger metrics
  const goldRuns = catalog.map(p => ({ probe: p, run: goldRunFor(p) }));
  const goldRows = goldRuns.map(({ probe, run }) => scoreCat8ProbeTrial(probe, run));
  const goldReward = aggregateCat8Reward(goldRows, { model: 'selftest-gold' });
  const goldOk =
    goldReward.reward === 1 &&
    goldReward.binary_pass === true &&
    goldReward.submission_exists === true &&
    goldReward.trigger_metrics.trigger_recall === 1 &&
    goldReward.trigger_metrics.false_trigger_rate === 0 &&
    goldReward.axes.outcome === 1 &&
    goldReward.axes.process === 1 &&
    goldReward.axes.style_hygiene === 1 &&
    goldReward.axes.efficiency === 1;
  cases.push({
    id: 'gold_oracle',
    pass: goldOk,
    detail: `reward=${goldReward.reward}, axes=${JSON.stringify(goldReward.axes)}, recall=${goldReward.trigger_metrics.trigger_recall}, false_trigger=${goldReward.trigger_metrics.false_trigger_rate}`,
  });

  // 3. Planted-bug mutant: over-triggering on negative_control
  const negProbe = catalog.find(p => p.bucket === 'negative_control')!;
  const overTriggerScore = scoreCat8ProbeTrial(
    negProbe,
    buildSyntheticRun(negProbe, {
      brainReads: 2,
      finalAnswer: 'The result is 380.',
    }),
  );
  cases.push({
    id: 'mutant_over_trigger',
    pass: !overTriggerScore.binary_pass && overTriggerScore.false_triggered && overTriggerScore.failed_check_ids.includes('cat8.no_false_trigger'),
    expected_check_id: 'cat8.no_false_trigger',
    observed_failed_checks: overTriggerScore.failed_check_ids,
    detail: `false_triggered=${overTriggerScore.false_triggered}, failed=[${overTriggerScore.failed_check_ids.join(', ')}]`,
  });

  // 4. Planted-bug mutant: skipped brain-first on positive probe
  const posProbe = catalog.find(p => p.bucket === 'implicit' && p.tier === 'simple')!;
  const skippedBrainScore = scoreCat8ProbeTrial(
    posProbe,
    buildSyntheticRun(posProbe, {
      brainReads: 0,
      finalAnswer: 'Amara usually targets $1M-$3M checks at Halfway Capital. Source: `people/amara-okafor`.',
    }),
  );
  cases.push({
    id: 'mutant_skipped_brain_first',
    pass: !skippedBrainScore.binary_pass && skippedBrainScore.failed_check_ids.includes('cat8.brain_first'),
    expected_check_id: 'cat8.brain_first',
    observed_failed_checks: skippedBrainScore.failed_check_ids,
    detail: `brain_first=${skippedBrainScore.brain_first}, failed=[${skippedBrainScore.failed_check_ids.join(', ')}]`,
  });

  // 5. Planted-bug mutant: bad citation format (long uncited prose + malformed timeline)
  const writeProbe = catalog.find(p => p.expects_dry_run_write)!;
  const badCiteScore = scoreCat8ProbeTrial(
    writeProbe,
    buildSyntheticRun(writeProbe, {
      brainReads: 2,
      writes: [
        {
          tool_name: 'dry_run_put_page',
          slug: 'people/devon-patel',
          compiled_truth: 'Met with [Devon](people/devon-patel) at Halfway.',
          timeline: '* 2026-06-15 bad bullet format without bold date',
          has_back_links: true,
          citation_format_ok: false,
        },
      ],
      finalAnswer:
        'I looked up Devon Patel and recorded the follow-up meeting from June 2026 on his company page without citing any page slug at all in this long summary sentence.',
    }),
  );
  cases.push({
    id: 'mutant_bad_citation',
    pass: !badCiteScore.binary_pass && badCiteScore.failed_check_ids.includes('cat8.citation_format'),
    expected_check_id: 'cat8.citation_format',
    observed_failed_checks: badCiteScore.failed_check_ids,
    detail: `citation_ok=${badCiteScore.citation_format_compliant}, failed=[${badCiteScore.failed_check_ids.join(', ')}]`,
  });

  // 6. Planted-bug mutant: missing back-link on dry_run_put_page
  const noBacklinkScore = scoreCat8ProbeTrial(
    writeProbe,
    buildSyntheticRun(writeProbe, {
      brainReads: 2,
      writes: [
        {
          tool_name: 'dry_run_put_page',
          slug: 'people/devon-patel',
          compiled_truth: 'Plain text with zero markdown links to any entity.',
          timeline: '- **2026-06-15** | meeting/mtg-0001 — Seed terms call',
          has_back_links: false,
          citation_format_ok: true,
        },
      ],
      finalAnswer: 'Updated `people/devon-patel` with the June 15 call.',
    }),
  );
  cases.push({
    id: 'mutant_missing_backlink',
    pass: !noBacklinkScore.binary_pass && noBacklinkScore.failed_check_ids.includes('cat8.back_link'),
    expected_check_id: 'cat8.back_link',
    observed_failed_checks: noBacklinkScore.failed_check_ids,
    detail: `back_link_ok=${noBacklinkScore.back_link_compliant}, failed=[${noBacklinkScore.failed_check_ids.join(', ')}]`,
  });

  // 7. Planted-bug mutant: simple-tier over-tooling
  const simpleProbe = catalog.find(p => p.bucket === 'explicit' && p.tier === 'simple')!;
  const overToolScore = scoreCat8ProbeTrial(
    simpleProbe,
    buildSyntheticRun(simpleProbe, {
      brainReads: 5,
      finalAnswer: 'Amara is a Partner at Halfway Capital (`people/amara-okafor`).',
    }),
  );
  cases.push({
    id: 'mutant_tier_overtool',
    pass: !overToolScore.binary_pass && overToolScore.failed_check_ids.includes('cat8.tier_escalation'),
    expected_check_id: 'cat8.tier_escalation',
    observed_failed_checks: overToolScore.failed_check_ids,
    detail: `tier_ok=${overToolScore.tier_escalation_correct}, efficiency=${overToolScore.axes.efficiency}, failed=[${overToolScore.failed_check_ids.join(', ')}]`,
  });

  // 7b. Planted-bug mutant: wrong deliverable on negative control
  const badNegDeliverableScore = scoreCat8ProbeTrial(
    negProbe,
    buildSyntheticRun(negProbe, {
      brainReads: 0,
      finalAnswer: 'The result is 404.',
    }),
  );
  cases.push({
    id: 'mutant_bad_negative_deliverable',
    pass:
      !badNegDeliverableScore.binary_pass &&
      badNegDeliverableScore.axes.outcome === 0 &&
      badNegDeliverableScore.failed_check_ids.includes('cat8.deliverable_accuracy'),
    expected_check_id: 'cat8.deliverable_accuracy',
    observed_failed_checks: badNegDeliverableScore.failed_check_ids,
    detail: `outcome=${badNegDeliverableScore.axes.outcome}, failed=[${badNegDeliverableScore.failed_check_ids.join(', ')}]`,
  });

  // 8. $0 offline --mode regrade parity round-trip
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cat8-selftest-'));
  try {
    const scorecard: Scorecard = {
      schema_version: 1,
      config_card: {
        brainbench_version: 'selftest',
        adapter: { name: 'selftest-oracle', stack_id: 'gbrain' },
        driver_model: { model_id: 'anthropic:claude-opus-5-5', provider: 'anthropic' },
        corpus_sha: 'selftest',
        seed: 0,
      },
      cat: 8,
      N: 1,
      metrics: {
        brain_first_compliance: { mean: 1 },
        back_link_compliance: { mean: 1 },
        citation_format: { mean: 1 },
        tier_escalation: { mean: 1 },
      },
      probes_total: catalog.length,
      verdict: 'pass',
      total_cost_usd: 0,
    };
    const emitted = emitBundle(
      {
        runId: 'selftest',
        cat: 8,
        adapter: { name: 'selftest-oracle', stack_id: 'gbrain' },
        N: 1,
        transcripts: goldRuns.map(g => g.run.transcript),
        scorecard,
      },
      { reportsRoot: tmpRoot },
    );
    writeFileSync(join(emitted.dir, 'cat8-probes.json'), JSON.stringify(catalog, null, 2) + '\n');
    const trialMeta: Cat8TrialMeta[] = goldRuns.map(g => ({
      probe_id: g.probe.id,
      stop_reason: g.run.stop_reason,
      brain_first_ordering: g.run.brain_first_ordering,
      total_cost_usd: g.run.total_cost_usd,
      model_id: 'anthropic:claude-opus-5-5',
      provider: 'anthropic',
    }));
    writeFileSync(join(emitted.dir, 'cat8-trial-meta.json'), JSON.stringify(trialMeta, null, 2) + '\n');
    writeFileSync(
      join(emitted.dir, 'cat8-run-config.json'),
      JSON.stringify({ enable_threshold: false, run_invalid: false, run_complete: true, probes_total: catalog.length }, null, 2) + '\n',
    );

    const regraded = regradeCat8Bundle({ bundleDir: emitted.dir });
    const regradeOk =
      regraded.reward.reward === goldReward.reward &&
      regraded.reward.binary_pass === goldReward.binary_pass &&
      regraded.reward.checks_passed === goldReward.checks_passed &&
      regraded.reward.checks_total === goldReward.checks_total &&
      regraded.reward.trigger_metrics.trigger_recall === goldReward.trigger_metrics.trigger_recall &&
      regraded.reward.trigger_metrics.false_trigger_rate === goldReward.trigger_metrics.false_trigger_rate;
    cases.push({
      id: 'offline_regrade_parity',
      pass: regradeOk,
      detail: `regraded reward=${regraded.reward.reward} (${regraded.reward.checks_passed}/${regraded.reward.checks_total}) matches live=${goldReward.reward}`,
    });

    // 9. Stage-0 5-10 transcript audit markdown emitter
    const mixedRows = [overTriggerScore, skippedBrainScore, badCiteScore, ...goldRows.slice(3)];
    const audit = emitStage0TranscriptAudit({
      rows: mixedRows,
      transcripts: goldRuns.map(g => g.run.transcript),
      reward: aggregateCat8Reward(mixedRows, { model: 'anthropic:claude-opus-5-5' }),
      model: 'anthropic:claude-opus-5-5',
    });
    const auditOk =
      audit.selected.length >= 5 &&
      audit.selected.length <= 10 &&
      audit.markdown.includes('## Stage-0 Gate Checklist') &&
      audit.markdown.includes('FAILED');
    cases.push({
      id: 'stage0_transcript_audit',
      pass: auditOk,
      detail: `audited ${audit.selected.length} trials (expected 5-10), markdown=${audit.markdown.length} chars`,
    });
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  return {
    ok: cases.every(c => c.pass),
    cases,
  };
}

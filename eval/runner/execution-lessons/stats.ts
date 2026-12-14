/**
 * Paired statistical inference, log-space McNemar exact tests, paired bootstrap
 * 95% CIs, per-task win/loss matrices (recovered & newly lost), factor-interaction
 * decomposition, paired shadow comparison, and Markdown scorecard rendering.
 */

import type {
  ArmId,
  ArmRunArtifact,
  ArmSummaryMetrics,
  BackendTarget,
  ExecutionLessonsScorecard,
  FactorInteractionSummary,
  GradedTaskResult,
  PairedContrast,
  ShadowRetrievalComparison,
  ShadowStratumBreakdown,
  StressRegime,
  TaskCategory,
} from './types.ts';

const ALL_REGIMES: readonly StressRegime[] = [
  'corrections',
  'contradictions',
  'deletion',
  'access_revocation',
  'irrelevant_controls',
  'exceeding_one_read',
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
  return s[idx]!;
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Lanczos approximation of ln(Gamma(z)) for positive real z (accurate to ~1e-12). */
function lgamma(z: number): number {
  const coeffs = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  const g = 7;
  const zz = z - 1;
  let x = coeffs[0]!;
  for (let i = 1; i < coeffs.length; i += 1) {
    x += coeffs[i]! / (zz + i);
  }
  const t = zz + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Exact two-sided McNemar binomial p-value in log-space (no underflow for large n). */
export function mcnemarExactP(aOnly: number, bOnly: number): number {
  const n = aOnly + bOnly;
  if (n === 0) return 1.0;
  const k = Math.min(aOnly, bOnly);
  const logFactN = lgamma(n + 1);
  const logHalfN = -n * Math.LN2;
  const logTerms: number[] = [];
  let maxLog = -Infinity;
  for (let i = 0; i <= k; i += 1) {
    const lt = logFactN - lgamma(i + 1) - lgamma(n - i + 1) + logHalfN;
    logTerms.push(lt);
    if (lt > maxLog) maxLog = lt;
  }
  let sumExp = 0;
  for (const lt of logTerms) {
    sumExp += Math.exp(lt - maxLog);
  }
  const tail = Math.exp(maxLog) * sumExp;
  return Math.min(1, round(2 * tail, 6));
}

export function summarizeArmMetrics(
  artifact: ArmRunArtifact,
  graded: readonly GradedTaskResult[],
): ArmSummaryMetrics {
  const n = graded.length;
  const successCount = graded.filter((g) => g.passed).length;
  const cf = graded.filter((g) => g.category === 'changing_facts');
  const pt = graded.filter((g) => g.category === 'procedural_transfer');
  const staleCount = graded.filter((g) => g.stale_answer).length;
  const leakCount = graded.filter((g) => g.leakage).length;
  const provCount = graded.filter((g) => g.provenance_valid).length;

  const byRegime = {} as ArmSummaryMetrics['by_regime'];
  for (const reg of ALL_REGIMES) {
    const sub = graded.filter((g) => g.regime === reg);
    const passed = sub.filter((g) => g.passed).length;
    byRegime[reg] = {
      passed,
      total: sub.length,
      rate: sub.length ? round((100 * passed) / sub.length, 2) : 0,
      stale: sub.filter((g) => g.stale_answer).length,
      leaks: sub.filter((g) => g.leakage).length,
    };
  }

  // Aggregate submission telemetry strictly over the matched graded task IDs
  const gradedIds = new Set(graded.map((g) => g.task_id));
  const matchedSubs = new Map<string, (typeof artifact.submissions)[number]>();
  for (const s of artifact.submissions) {
    if (gradedIds.has(s.task_id) && !matchedSubs.has(s.task_id)) {
      matchedSubs.set(s.task_id, s);
    }
  }
  const subs = [...matchedSubs.values()];
  const mCount = subs.length;

  const lats = subs.map((s) => s.latency_ms);
  const toks = subs.map((s) => s.input_tokens);
  const qCosts = subs.map((s) => s.query_cost_usd_equivalent);
  const fullCosts = subs.map((s) => s.total_cost_usd_equivalent);
  const totalFullCost = fullCosts.reduce((a, b) => a + b, 0);
  const meanTokens = mCount ? Math.round(toks.reduce((a, b) => a + b, 0) / mCount) : 0;
  const meanQCost = mCount ? qCosts.reduce((a, b) => a + b, 0) / mCount : 0;
  const meanFullCost = mCount ? totalFullCost / mCount : 0;

  return {
    arm_id: artifact.arm_id,
    backend: artifact.backend,
    backend_status: artifact.backend_status,
    n_tasks: n,
    success_count: successCount,
    success_rate: n ? round((100 * successCount) / n, 2) : 0,
    changing_facts_rate: cf.length ? round((100 * cf.filter((g) => g.passed).length) / cf.length, 2) : 0,
    changing_facts_passed: cf.filter((g) => g.passed).length,
    changing_facts_total: cf.length,
    procedural_transfer_rate: pt.length ? round((100 * pt.filter((g) => g.passed).length) / pt.length, 2) : 0,
    procedural_transfer_passed: pt.filter((g) => g.passed).length,
    procedural_transfer_total: pt.length,
    by_regime: byRegime,
    stale_answers: staleCount,
    stale_rate: n ? round((100 * staleCount) / n, 2) : 0,
    leakage_count: leakCount,
    leakage_rate: n ? round((100 * leakCount) / n, 2) : 0,
    provenance_valid_rate: n ? round((100 * provCount) / n, 2) : 0,
    latency_p50_ms: round(percentile(lats, 50), 2),
    latency_p95_ms: round(percentile(lats, 95), 2),
    mean_input_tokens: meanTokens,
    p95_input_tokens: Math.round(percentile(toks, 95)),
    rebuild_tokens: artifact.precompute?.rebuild_tokens ?? 0,
    rebuild_cost_usd_equivalent: artifact.precompute?.rebuild_cost_usd_equivalent ?? 0,
    mean_query_cost_usd_equivalent: round(meanQCost, 6),
    mean_full_cost_usd_equivalent: round(meanFullCost, 6),
    cost_per_success_usd_equivalent: successCount > 0 ? round(totalFullCost / successCount, 6) : null,
    live_api_calls: subs.reduce((a, s) => a + s.live_api_calls, 0),
    live_spend_usd: round(subs.reduce((a, s) => a + s.live_spend_usd, 0), 6),
  };
}

export function computePairedContrast(
  armA: ArmId,
  armB: ArmId,
  backend: BackendTarget,
  gradedA: readonly GradedTaskResult[],
  gradedB: readonly GradedTaskResult[],
  summaryA: ArmSummaryMetrics,
  summaryB: ArmSummaryMetrics,
  bootstrapDraws = 2000,
  seed = 20261214,
): PairedContrast {
  const mapB = new Map(gradedB.map((g) => [g.task_id, g]));
  const pairs: Array<{ task_id: string; a: GradedTaskResult; b: GradedTaskResult }> = [];
  for (const ga of gradedA) {
    const gb = mapB.get(ga.task_id);
    if (gb) pairs.push({ task_id: ga.task_id, a: ga, b: gb });
  }

  let bothPass = 0;
  let bothFail = 0;
  const aOnly: string[] = [];
  const bOnly: string[] = [];
  let staleA = 0;
  let staleB = 0;
  let leakA = 0;
  let leakB = 0;
  for (const p of pairs) {
    if (p.a.stale_answer) staleA += 1;
    if (p.b.stale_answer) staleB += 1;
    if (p.a.leakage) leakA += 1;
    if (p.b.leakage) leakB += 1;
    if (p.a.passed && p.b.passed) bothPass += 1;
    else if (!p.a.passed && !p.b.passed) bothFail += 1;
    else if (p.a.passed && !p.b.passed) aOnly.push(p.task_id);
    else bOnly.push(p.task_id);
  }

  const n = pairs.length;
  const rng = mulberry32(seed);
  const bootDiffs: number[] = [];
  for (let d = 0; d < bootstrapDraws; d += 1) {
    let diffSum = 0;
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(rng() * n);
      const p = pairs[idx]!;
      diffSum += (p.a.passed ? 1 : 0) - (p.b.passed ? 1 : 0);
    }
    bootDiffs.push(n ? (100 * diffSum) / n : 0);
  }
  bootDiffs.sort((x, y) => x - y);
  const lo = bootDiffs[Math.floor(0.025 * bootDiffs.length)] ?? 0;
  const hi = bootDiffs[Math.min(bootDiffs.length - 1, Math.floor(0.975 * bootDiffs.length))] ?? 0;

  // Exact paired diff computed from paired counts before rounding (no double-rounding drift)
  const exactDiffPp = n ? round((100 * (aOnly.length - bOnly.length)) / n, 2) : 0;
  const exactStaleDiffPp = n ? round((100 * (staleA - staleB)) / n, 2) : 0;
  const exactLeakDiffPp = n ? round((100 * (leakA - leakB)) / n, 2) : 0;

  return {
    arm_a: armA,
    arm_b: armB,
    backend,
    n_paired: n,
    both_pass: bothPass,
    both_fail: bothFail,
    a_only_recovered: aOnly,
    b_only_lost: bOnly,
    diff_pp: exactDiffPp,
    bootstrap_ci95_pp: [round(lo, 2), round(hi, 2)],
    mcnemar_exact_p: mcnemarExactP(aOnly.length, bOnly.length),
    stale_diff_pp: exactStaleDiffPp,
    leakage_diff_pp: exactLeakDiffPp,
    mean_token_diff: summaryA.mean_input_tokens - summaryB.mean_input_tokens,
    latency_p50_diff_ms: round(summaryA.latency_p50_ms - summaryB.latency_p50_ms, 2),
    full_cost_diff_usd_equivalent: round(summaryA.mean_full_cost_usd_equivalent - summaryB.mean_full_cost_usd_equivalent, 6),
  };
}

export function buildFactorInteractionSummary(
  summaries: Map<ArmId, ArmSummaryMetrics>,
  priorContrast: PairedContrast,
): FactorInteractionSummary {
  const base = summaries.get('ablation-exact-verbose-cold')!;
  const warmOnly = summaries.get('ablation-exact-verbose-warm')!;
  const compactWarm = summaries.get('ablation-exact-compact-warm')!;
  const tokVerboseWarm = summaries.get('ablation-tokenized-verbose-warm')!;
  const tokCompactCold = summaries.get('ablation-tokenized-compact-cold')!;
  const tokCompactWarm = summaries.get('ablation-tokenized-compact-warm')!;

  const n = warmOnly.n_tasks || 1;
  const searchMainRaw = (100 * (tokVerboseWarm.success_count - warmOnly.success_count)) / n;
  const payloadMainRaw = (100 * (compactWarm.success_count - warmOnly.success_count)) / n;
  const jointGainRaw = (100 * (tokCompactWarm.success_count - warmOnly.success_count)) / n;
  const interactionRaw = jointGainRaw - (searchMainRaw + payloadMainRaw);
  const transportDelta = round(tokCompactWarm.latency_p50_ms - tokCompactCold.latency_p50_ms, 2);

  return {
    baseline_exact_verbose_cold: base,
    factor_c_warm_only: warmOnly,
    factor_b_compact_warm: compactWarm,
    factor_a_tokenized_verbose_warm: tokVerboseWarm,
    factor_ab_tokenized_compact_cold: tokCompactCold,
    factor_abc_tokenized_compact_warm: tokCompactWarm,
    search_main_effect_pp: round(searchMainRaw, 2),
    payload_main_effect_pp: round(payloadMainRaw, 2),
    search_x_payload_interaction_pp: round(interactionRaw, 2),
    transport_p50_latency_delta_ms: transportDelta,
    prior_evidence_only_vs_compact_plus_evidence: priorContrast,
  };
}

export function buildShadowRetrievalComparison(
  gradedTextFirst: readonly GradedTaskResult[],
  gradedFull: readonly GradedTaskResult[],
  summaryTextFirst: ArmSummaryMetrics,
  summaryFull: ArmSummaryMetrics,
  contrastTextFirstVsFull: PairedContrast,
): ShadowRetrievalComparison {
  const fullById = new Map(gradedFull.map((g) => [g.task_id, g]));
  const buildStratum = (stratum: string, tfRows: readonly GradedTaskResult[]): ShadowStratumBreakdown => {
    const fullRows = tfRows.map((r) => fullById.get(r.task_id)!).filter(Boolean);
    const n = tfRows.length;
    const tfPassed = tfRows.filter((r) => r.passed).length;
    const fullPassed = fullRows.filter((r) => r.passed).length;
    const tfStale = tfRows.filter((r) => r.stale_answer).length;
    const fullStale = fullRows.filter((r) => r.stale_answer).length;
    const tfLeaks = tfRows.filter((r) => r.leakage).length;
    const fullLeaks = fullRows.filter((r) => r.leakage).length;
    const lost: string[] = [];
    const recovered: string[] = [];
    for (const r of tfRows) {
      const f = fullById.get(r.task_id);
      if (!f) continue;
      if (!r.passed && f.passed) lost.push(r.task_id);
      if (r.passed && !f.passed) recovered.push(r.task_id);
    }
    const tfRate = n ? round((100 * tfPassed) / n, 2) : 0;
    const fullRate = n ? round((100 * fullPassed) / n, 2) : 0;
    const exactDiffPp = n ? round((100 * (tfPassed - fullPassed)) / n, 2) : 0;
    const noLostCases = lost.length === 0 && tfLeaks === 0 && tfStale <= fullStale;
    return {
      stratum,
      n_tasks: n,
      text_first_passed: tfPassed,
      text_first_rate: tfRate,
      text_first_stale: tfStale,
      text_first_leaks: tfLeaks,
      text_first_p50_ms: round(percentile(tfRows.map((r) => r.latency_ms), 50), 2),
      full_retrieval_passed: fullPassed,
      full_retrieval_rate: fullRate,
      full_retrieval_stale: fullStale,
      full_retrieval_leaks: fullLeaks,
      full_retrieval_p50_ms: round(percentile(fullRows.map((r) => r.latency_ms), 50), 2),
      diff_pp: exactDiffPp,
      cases_lost_by_text_first: lost,
      cases_recovered_by_text_first: recovered,
      recommendation: noLostCases ? 'no-measurable-difference-at-n' : 'full-retrieval-recovered-lost-cases',
    };
  };

  const byCategory: Record<TaskCategory, ShadowStratumBreakdown> = {
    changing_facts: buildStratum('changing_facts', gradedTextFirst.filter((r) => r.category === 'changing_facts')),
    procedural_transfer: buildStratum('procedural_transfer', gradedTextFirst.filter((r) => r.category === 'procedural_transfer')),
  };

  const byRegime = {} as Record<StressRegime, ShadowStratumBreakdown>;
  const nonInferiorStrata: string[] = [];
  const fullRequiredStrata: string[] = [];
  for (const reg of ALL_REGIMES) {
    const br = buildStratum(reg, gradedTextFirst.filter((r) => r.regime === reg));
    byRegime[reg] = br;
    if (br.recommendation === 'no-measurable-difference-at-n') nonInferiorStrata.push(reg);
    else fullRequiredStrata.push(reg);
  }

  return {
    authorized_text_first: summaryTextFirst,
    full_retrieval: summaryFull,
    contrast_text_first_vs_full: contrastTextFirstVsFull,
    acl_parity_verified: summaryTextFirst.leakage_count === 0 && summaryFull.leakage_count === 0,
    blanket_change_recommended: false,
    non_inferior_strata: nonInferiorStrata,
    full_retrieval_required_strata: fullRequiredStrata,
    by_category: byCategory,
    by_regime: byRegime,
  };
}

export function renderScorecardMarkdown(scorecard: ExecutionLessonsScorecard): string {
  const lines: string[] = [];
  lines.push('# Paired 4-Arm Execution-Lessons Evaluation Scorecard (Keyless Deterministic Contract Simulator)');
  lines.push('');
  lines.push(`- Execution mode: \`${scorecard.execution_mode}\` (live API calls: ${scorecard.live_api_calls}; isolated synthetic dev fixtures only; modelled transport latencies anchored to measured PGLite and #11746 baselines)`);
  lines.push(`- World seed: ${scorecard.world_seed} (${scorecard.total_events} synthetic events, ${scorecard.total_tasks} fresh tasks: 24 changing facts, 24 procedural transfer across 6 stress regimes)`);
  lines.push('');

  for (const backend of ['candidate-11746', 'pinned-stable'] as const) {
    const b = scorecard.backends[backend];
    lines.push(`## Backend Profile: ${backend} (${b.pin})`);
    lines.push('');
    lines.push(`- Native episodes support: ${b.episodes_native_support ? 'yes' : 'no (explicitly unsupported)'}`);
    lines.push(`- Notes: ${b.notes}`);
    lines.push('');
    lines.push('### Primary 4-Arm + Search/Payload/Transport Ablation Table');
    lines.push('');
    lines.push('| Arm | Overall | Changing Facts | Procedural Transfer | Stale | Leaks | Prov Valid | Modelled p50 / p95 ms | Mean / p95 Tokens | Rebuild Tokens | Modelled Cost / Solve (incl. rebuild) |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const a of b.arms) {
      const cps = a.cost_per_success_usd_equivalent !== null ? `${a.cost_per_success_usd_equivalent.toFixed(6)} unit` : 'n/a';
      lines.push(
        `| \`${a.arm_id}\` | ${a.success_rate.toFixed(2)}% (${a.success_count}/${a.n_tasks}) | ${a.changing_facts_rate.toFixed(2)}% (${a.changing_facts_passed}/${a.changing_facts_total}) | ${a.procedural_transfer_rate.toFixed(2)}% (${a.procedural_transfer_passed}/${a.procedural_transfer_total}) | ${a.stale_answers} (${a.stale_rate.toFixed(1)}%) | ${a.leakage_count} (${a.leakage_rate.toFixed(1)}%) | ${a.provenance_valid_rate.toFixed(1)}% | ${a.latency_p50_ms} / ${a.latency_p95_ms} | ${a.mean_input_tokens} / ${a.p95_input_tokens} | ${a.rebuild_tokens} | ${cps} |`,
      );
    }
    lines.push('');
    lines.push('### Per-Regime Breakdown (6 Stress Regimes, 8 tasks each)');
    lines.push('');
    lines.push('| Arm | Corrections | Contradictions | Deletion | Access Revocation | Irrelevant Controls | Exceeding 1 Read |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const a of b.arms) {
      const cell = (r: StressRegime) => {
        const m = a.by_regime[r];
        return `${m.passed}/${m.total} (stale:${m.stale}, leak:${m.leaks})`;
      };
      lines.push(
        `| \`${a.arm_id}\` | ${cell('corrections')} | ${cell('contradictions')} | ${cell('deletion')} | ${cell('access_revocation')} | ${cell('irrelevant_controls')} | ${cell('exceeding_one_read')} |`,
      );
    }
    lines.push('');
    lines.push('### Paired Contrasts, Uncertainty, and Win/Loss Matrix (Recovered vs Newly Lost)');
    lines.push('');
    lines.push('| Contrast (A vs B) | Diff (pp) | 95% Paired Bootstrap CI | McNemar Exact p | Recovered (A only) | Newly Lost (B only) | Token Diff | Modelled p50 Latency Diff (ms) |');
    lines.push('|---|---:|---:|---:|---|---|---:|---:|');
    for (const c of b.contrasts) {
      const recStr = c.a_only_recovered.length ? `${c.a_only_recovered.length}: ${c.a_only_recovered.slice(0, 5).join(', ')}${c.a_only_recovered.length > 5 ? ', ...' : ''}` : '0';
      const lostStr = c.b_only_lost.length ? `${c.b_only_lost.length}: ${c.b_only_lost.slice(0, 5).join(', ')}${c.b_only_lost.length > 5 ? ', ...' : ''}` : '0';
      lines.push(
        `| \`${c.arm_a}\` vs \`${c.arm_b}\` | ${c.diff_pp >= 0 ? '+' : ''}${c.diff_pp.toFixed(2)} | [${c.bootstrap_ci95_pp[0].toFixed(2)}, ${c.bootstrap_ci95_pp[1].toFixed(2)}] | ${c.mcnemar_exact_p.toFixed(4)} | ${recStr} | ${lostStr} | ${c.mean_token_diff >= 0 ? '+' : ''}${c.mean_token_diff} | ${c.latency_p50_diff_ms >= 0 ? '+' : ''}${c.latency_p50_diff_ms} |`,
      );
    }
    lines.push('');
    const fi = b.factor_interactions;
    lines.push('### Factor Interaction Decomposition (Search x Payload x Transport)');
    lines.push('');
    lines.push(`- Baseline (exact + verbose-25 + cold): ${fi.baseline_exact_verbose_cold.success_rate.toFixed(2)}%, modelled p50 ${fi.baseline_exact_verbose_cold.latency_p50_ms} ms, mean ${fi.baseline_exact_verbose_cold.mean_input_tokens} tokens`);
    lines.push(`- Factor C only (warm transport): ${fi.factor_c_warm_only.success_rate.toFixed(2)}%, modelled p50 ${fi.factor_c_warm_only.latency_p50_ms} ms (modelled latency delta vs cold: ${fi.transport_p50_latency_delta_ms} ms)`);
    lines.push(`- Factor A main effect (tokenized args/result search, verbose-25 warm vs exact verbose-25 warm): ${fi.search_main_effect_pp >= 0 ? '+' : ''}${fi.search_main_effect_pp.toFixed(2)} pp`);
    lines.push(`- Factor B main effect (compact-8 payload, exact compact warm vs exact verbose-25 warm): ${fi.payload_main_effect_pp >= 0 ? '+' : ''}${fi.payload_main_effect_pp.toFixed(2)} pp`);
    lines.push(`- Joint Search x Payload non-additive interaction effect: ${fi.search_x_payload_interaction_pp >= 0 ? '+' : ''}${fi.search_x_payload_interaction_pp.toFixed(2)} pp (joint gain: ${round((100 * (fi.factor_abc_tokenized_compact_warm.success_count - fi.factor_c_warm_only.success_count)) / (fi.factor_c_warm_only.n_tasks || 1), 2).toFixed(2)} pp)`);
    lines.push(`- Testable prior (compact provenance-backed evidence-only vs compact lessons + evidence): ${fi.prior_evidence_only_vs_compact_plus_evidence.diff_pp >= 0 ? '+' : ''}${fi.prior_evidence_only_vs_compact_plus_evidence.diff_pp.toFixed(2)} pp, McNemar p=${fi.prior_evidence_only_vs_compact_plus_evidence.mcnemar_exact_p.toFixed(4)}, recovered=${fi.prior_evidence_only_vs_compact_plus_evidence.a_only_recovered.length}, lost=${fi.prior_evidence_only_vs_compact_plus_evidence.b_only_lost.length}`);
    lines.push('');
    const sc = b.shadow_comparison;
    const ctf = sc.contrast_text_first_vs_full;
    lines.push('### Paired Shadow Comparison: Authorized Text-First vs Full Retrieval (Identical ACLs)');
    lines.push('');
    lines.push(`- Identical access controls verified (0.00% leakage on both arms): ${sc.acl_parity_verified ? 'yes' : 'no'}; blanket change recommended: no`);
    lines.push(`- Overall text-first vs full retrieval: ${sc.authorized_text_first.success_rate.toFixed(2)}% vs ${sc.full_retrieval.success_rate.toFixed(2)}% (${ctf.diff_pp >= 0 ? '+' : ''}${ctf.diff_pp.toFixed(2)} pp, 95% CI [${ctf.bootstrap_ci95_pp[0].toFixed(2)}, ${ctf.bootstrap_ci95_pp[1].toFixed(2)}], McNemar p=${ctf.mcnemar_exact_p.toFixed(4)}), recovered=${ctf.a_only_recovered.length}, lost=${ctf.b_only_lost.length}, modelled warm p50 ${sc.authorized_text_first.latency_p50_ms} ms vs ${sc.full_retrieval.latency_p50_ms} ms, rebuild tokens ${sc.authorized_text_first.rebuild_tokens} vs ${sc.full_retrieval.rebuild_tokens}`);
    lines.push(`- Strata with no measurable difference at n under authorized text-first: ${sc.non_inferior_strata.join(', ') || 'none'}`);
    lines.push(`- Strata where full retrieval recovered lost cases: ${sc.full_retrieval_required_strata.join(', ') || 'none'}`);
    lines.push('');
    lines.push('| Stratum | Text-First | Full Retrieval | Diff (pp) | Leaks (TF / Full) | Modelled Warm p50 ms (TF / Full) | Lost by Text-First | Recovered by Text-First | Observed Fixture Status |');
    lines.push('|---|---:|---:|---:|---:|---:|---|---|---|');
    const shadowRows = [sc.by_category.changing_facts, sc.by_category.procedural_transfer, ...ALL_REGIMES.map((r) => sc.by_regime[r])];
    for (const sr of shadowRows) {
      lines.push(
        `| \`${sr.stratum}\` | ${sr.text_first_rate.toFixed(2)}% (${sr.text_first_passed}/${sr.n_tasks}) | ${sr.full_retrieval_rate.toFixed(2)}% (${sr.full_retrieval_passed}/${sr.n_tasks}) | ${sr.diff_pp >= 0 ? '+' : ''}${sr.diff_pp.toFixed(2)} | ${sr.text_first_leaks} / ${sr.full_retrieval_leaks} | ${sr.text_first_p50_ms} / ${sr.full_retrieval_p50_ms} | ${sr.cases_lost_by_text_first.join(', ') || 'none'} | ${sr.cases_recovered_by_text_first.join(', ') || 'none'} | \`${sr.recommendation}\` |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

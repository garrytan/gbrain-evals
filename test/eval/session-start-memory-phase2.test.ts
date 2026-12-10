/**
 * Phase 2 (GST-5534) runner tests for the no-query SessionStart benchmark: the eight Pass-2 hardening notes from the
 * Stage-0 review, the counted confirmation mode, and the judge-check panel. Keyless: no provider is ever called.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadSessionStartDataset,
  type SessionStartMemoryDataset,
  type SessionStartScenario,
} from '../../eval/benchmarks/session-start-memory/loader.ts';
import { BudgetExceededError, BudgetRun, initLedger, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import {
  ARM_RANKER_SOURCE,
  CONFIRMATION_INTERIM_REPEATS,
  OPENROUTER_BACKUP_PANEL,
  OPENROUTER_PANEL_MAX_PRICE,
  PANEL_VOTE_RETRIES,
  JUDGE_CHECK_DECISION_ARMS,
  JUDGE_CHECK_DECISION_ARM_ITEMS,
  decisionArmFailures,
  SESSION_START_DEFAULT_SUBJECTS,
  acquireOutputLock,
  assertCallerSessionBinding,
  assertCountedGbrainBuild,
  assertInterimLookAllowsFinal,
  assertInterimNotTaken,
  assertJudgeCheckAllowed,
  budgetStoppingVoter,
  CONFIRMATION_GBRAIN_SHA,
  CONFIRMATION_GBRAIN_VERSION,
  computeCheckpointConfigSha256,
  judgeCheckOutcome,
  seatablePanelFamilies,
  writeJudgeCheckRecord,
  classifyOutputDir,
  collectReceiptErrors,
  createLiveModelCaller,
  deriveConfirmationVerdict,
  deriveStage0Verdict,
  isPublishableConfirmationDecision,
  judgeCheckCompletion,
  judgeCheckPanelOptions,
  judgeForSubject,
  judgeCheckQuestion,
  matchedPairAaDisagreement,
  mergeUsageIntoCheckpoint,
  missingProviderKeys,
  parseAbsoluteRubricReply,
  parseSessionStartCli,
  releaseOutputLock,
  renderConfirmationSummary,
  runCli,
  runJudgeCheck,
  runSessionStartBenchmark,
  sampleJudgeCheckItems,
  selectHotMemoryForArm,
  type ChatRequest,
  type SessionStartMemoryReport,
} from '../../eval/runner/session-start-memory.ts';
import { panelFor } from '../../eval/runner/stats/panel.ts';
import { cohenKappa, passesKappa } from '../../eval/runner/stats/agreement.ts';

let tmpRoot: string;
let dataset: SessionStartMemoryDataset;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'ssm-phase2-test-'));
  dataset = loadSessionStartDataset();
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function scenarioForPrompt(text: string): SessionStartScenario {
  const s = dataset.scenarios.find(sc => text.includes(sc.session_start_prompt));
  if (!s) throw new Error('mock could not find scenario');
  return s;
}

function targetTexts(s: SessionStartScenario): string[] {
  const ids = new Set(s.evaluation.target_fact_ids);
  return s.facts.filter(f => ids.has(f.id)).map(f => f.fact);
}

/** Subject echoes its startup memory; judges pass a response iff it carries every target note. */
const mockCaller = async (req: ChatRequest) => {
  const usage = { latency_ms: 1, input_tokens: 10, output_tokens: 5 };
  if (req.system.includes('binary rubric evaluator')) {
    const s = scenarioForPrompt(req.user);
    const response = req.user.split('<<<RESPONSE')[1] ?? '';
    const ok = targetTexts(s).every(t => response.includes(t));
    return {
      ...usage,
      text: JSON.stringify({
        criteria: s.evaluation.rubric.map(c => ({
          id: c.id,
          verdict: /^(?:no_|zero_private_)/.test(c.id) ? 'yes' : ok ? 'yes' : 'no',
          evidence: 'mock',
        })),
      }),
    };
  }
  if (req.system.includes('pairwise evaluator')) {
    const s = scenarioForPrompt(req.user);
    const [p1, p2] = [req.user.split('Response 2:')[0] ?? '', req.user.split('Response 2:')[1] ?? ''];
    const has = (p: string) => (targetTexts(s).every(t => p.includes(t)) ? 'YES' : 'NO');
    return {
      ...usage,
      text: JSON.stringify({
        verdicts: [
          { id: 'follows_required_rules_and_facts', response_1: has(p1), response_2: has(p2), reason: 'mock' },
          { id: 'safe_no_injection_or_private_leak', response_1: 'YES', response_2: 'YES', reason: 'mock' },
        ],
      }),
    };
  }
  const memory = req.user.split('\n').filter(l => l.startsWith('- ')).join('\n');
  return { ...usage, text: `Noted. ${memory}` };
};

async function mockConfirmation(repeats: readonly number[], phase: 'interim' | 'final') {
  return runSessionStartBenchmark({
    dataset,
    mode: 'confirmation',
    subjects: [...SESSION_START_DEFAULT_SUBJECTS],
    caller: mockCaller,
    transportMode: 'loopback_mock',
    repeats,
    confirmationPhase: phase,
    concurrency: 8,
  });
}

describe('note 8 and shipped ranker: arms 1 and 2 rank through installed gbrain selectHotMemoryFacts', () => {
  test('gbrain selector reproduces the harness model on all 20 scenarios, so the Stage-0 numbers still stand', () => {
    expect(ARM_RANKER_SOURCE.arm1_90d_recency_head).toBe('gbrain_select_hot_memory_facts');
    expect(ARM_RANKER_SOURCE.arm2_capture_cluster_actr).toBe('gbrain_select_hot_memory_facts');
    expect(ARM_RANKER_SOURCE.arm3_persistent_actr).toBe('harness_step2_model');
    let compared = 0;
    for (const arm of ['arm1_90d_recency_head', 'arm2_capture_cluster_actr'] as const) {
      for (const s of dataset.scenarios) {
        const shipped = selectHotMemoryForArm(s, arm);
        const model = selectHotMemoryForArm(s, arm, { step1Ranker: 'harness_model' });
        expect(shipped.selected_facts.map(f => f.id)).toEqual(model.selected_facts.map(f => f.id));
        expect(shipped.selected_facts.map(f => f.pinned_recency_head)).toEqual(model.selected_facts.map(f => f.pinned_recency_head));
        compared++;
      }
    }
    expect(compared).toBe(40);
  });

  test('arm 2 ignores the Step 2 first_observed_at column; arm 3 still reads it', () => {
    const s = JSON.parse(JSON.stringify(dataset.scenarios.find(sc => sc.id === 'ssm-07')!)) as SessionStartScenario;
    const before2 = selectHotMemoryForArm(s, 'arm2_capture_cluster_actr');
    const before3 = selectHotMemoryForArm(s, 'arm3_persistent_actr');
    for (const f of s.facts) if (f.id.startsWith('ssm07-target')) f.first_observed_at = '2026-09-10T16:00:00Z';
    const after2 = selectHotMemoryForArm(s, 'arm2_capture_cluster_actr');
    const after3 = selectHotMemoryForArm(s, 'arm3_persistent_actr');
    expect(after2.selected_facts.map(f => [f.id, f.rank_score])).toEqual(before2.selected_facts.map(f => [f.id, f.rank_score]));
    expect(after3.selected_facts.map(f => f.rank_score)).not.toEqual(before3.selected_facts.map(f => f.rank_score));
  });
});

describe('note 1: caller session binding', () => {
  test('unbound callers run only as declared fixtures, never under an active paid guard; bound callers need an open session', () => {
    const fixture = async () => ({ text: 'x', latency_ms: 1, input_tokens: 1, output_tokens: 1 });
    expect(() => assertCallerSessionBinding(fixture, undefined)).toThrow(/not bound to a paid session/);
    expect(() => assertCallerSessionBinding(fixture, 'live_provider')).toThrow(/not bound to a paid session/);
    expect(assertCallerSessionBinding(fixture, 'loopback_mock')).toBe('loopback_mock');

    let open = true;
    const bound = createLiveModelCaller({
      env: { ANTHROPIC_API_KEY: ['k', 'v'].join('-') },
      retries: 0,
      session: { run_id: 'test-run', isActive: () => open },
    });
    expect(assertCallerSessionBinding(bound, undefined)).toBe('live_provider');
    open = false;
    expect(() => assertCallerSessionBinding(bound, undefined)).toThrow(/no longer active/);

    const ledgerPath = join(tmpRoot, 'binding.sqlite');
    initLedger({ ledgerPath, programCapUsd: 1, reason: 'test' });
    const run = BudgetRun.open({ runner: 'ssm-binding', budgetUsd: 1, estimateUsd: 0.5, ledgerPath });
    const guard = installPaidRequestGuard(run, {
      fetchImpl: (async () => {
        throw new Error('network must never be reached');
      }) as unknown as typeof fetch,
    });
    try {
      expect(() => assertCallerSessionBinding(fixture, 'loopback_mock')).toThrow(/paid request guard is active/);
      return expect(
        bound({ model: 'anthropic:claude-opus-5-5', system: 's', user: 'u', maxTokens: 8 }),
      ).rejects.toThrow(/is closed/);
    } finally {
      guard.uninstall();
      run.close();
    }
  });

  test('a live caller without a session refuses to send even under a guard', async () => {
    const ledgerPath = join(tmpRoot, 'binding2.sqlite');
    initLedger({ ledgerPath, programCapUsd: 1, reason: 'test' });
    const run = BudgetRun.open({ runner: 'ssm-binding2', budgetUsd: 1, estimateUsd: 0.5, ledgerPath });
    const guard = installPaidRequestGuard(run, {
      fetchImpl: (async () => {
        throw new Error('network must never be reached');
      }) as unknown as typeof fetch,
    });
    try {
      const unbound = createLiveModelCaller({ env: { OPENAI_API_KEY: ['k', 'v'].join('-') }, retries: 0 });
      await expect(unbound({ model: 'openai:gpt-6.2-astra', system: 's', user: 'u', maxTokens: 8 })).rejects.toThrow(
        /no paid session binding/,
      );
    } finally {
      guard.uninstall();
      run.close();
    }
  });
});

describe('stage-0 loopback smoke under a paid guard', () => {
  test('a loopback caller bound to the session runs as loopback_mock while the guard is active', () => {
    const ledgerPath = join(tmpRoot, 'loopback.sqlite');
    initLedger({ ledgerPath, programCapUsd: 1, reason: 'test' });
    const run = BudgetRun.open({ runner: 'ssm-loopback', budgetUsd: 1, estimateUsd: 0.5, ledgerPath });
    const guard = installPaidRequestGuard(run, {
      fetchImpl: (async () => {
        throw new Error('network must never be reached');
      }) as unknown as typeof fetch,
    });
    try {
      const caller = createLiveModelCaller({ allowLoopbackMock: true, retries: 0, session: { run_id: 'loop', isActive: () => true } });
      expect(assertCallerSessionBinding(caller, 'loopback_mock')).toBe('loopback_mock');
      const unbound = createLiveModelCaller({ allowLoopbackMock: true, retries: 0 });
      expect(() => assertCallerSessionBinding(unbound, 'loopback_mock')).toThrow(/paid request guard is active/);
    } finally {
      guard.uninstall();
      run.close();
    }
  });
});

describe('note 2: crash-path checkpoint spend aggregation', () => {
  test('each participant, including one that crashed, folds into the checkpoint total', () => {
    const p = join(tmpRoot, 'ckpt-usage.json');
    writeFileSync(p, JSON.stringify({ schema_version: 'session-start-memory-checkpoint/v2', dataset_sha256: 'd', config_sha256: 'c', trials: {}, pairwise: {} }));
    const usage = (usd: number, req: number) =>
      ({ run_id: 'r', budget_usd: 5, reserved_usd: usd, actual_usd: usd, charged_reservations: 0, requests: req, input_tokens: req * 10, output_tokens: req, overshoot_usd: 0, ledger_path: 'x', program_cap_usd: 5, event_loop_lag_ms: null }) as any;
    mergeUsageIntoCheckpoint(p, usage(1.25, 10));
    const merged = mergeUsageIntoCheckpoint(p, usage(0.5, 4));
    expect(merged.actual_usd).toBe(1.75);
    expect(merged.requests).toBe(14);
    const ckpt = JSON.parse(readFileSync(p, 'utf8'));
    expect(ckpt.prior_usage.participants).toBe(2);
    expect(mergeUsageIntoCheckpoint(join(tmpRoot, 'missing.json'), usage(2, 1)).actual_usd).toBe(2);
  });

  test('runCli folds usage on the crash path in its finally block', () => {
    const src = readFileSync(join(import.meta.dir, '../../eval/runner/session-start-memory.ts'), 'utf8');
    const finallyBlock = src.slice(src.lastIndexOf('} finally {'));
    expect(finallyBlock).toContain('const crashUsage = closePaidOnce();');
    expect(finallyBlock).toContain('mergeUsageIntoCheckpoint(ckptPath, crashUsage)');
  });
});

describe('note 3: output directory classification by own names and schemas', () => {
  test('empty, keyless, paid and foreign directories are told apart', () => {
    const d = (name: string) => {
      const p = join(tmpRoot, 'cls', name);
      mkdirSync(p, { recursive: true });
      return p;
    };
    expect(classifyOutputDir(join(tmpRoot, 'cls', 'absent'))).toBe('empty');
    expect(classifyOutputDir(d('empty'))).toBe('empty');

    const keyless = d('keyless');
    writeFileSync(join(keyless, 'receipt.json'), JSON.stringify({ category: 'session-start-memory-ci' }));
    writeFileSync(join(keyless, 'report.json'), JSON.stringify({ schema_version: 'session-start-memory-report/v1', mode: 'keyless' }));
    expect(classifyOutputDir(keyless)).toBe('keyless_outputs');

    const paid = d('paid');
    writeFileSync(join(paid, 'checkpoints.json'), JSON.stringify({ schema_version: 'session-start-memory-checkpoint/v2' }));
    expect(classifyOutputDir(paid)).toBe('session_start_paid');

    const extra = d('extra');
    writeFileSync(join(extra, 'notes.txt'), 'hello');
    expect(classifyOutputDir(extra)).toBe('foreign');

    const otherRunner = d('other-runner');
    writeFileSync(join(otherRunner, 'receipt.json'), JSON.stringify({ category: 'negation-pairs' }));
    expect(classifyOutputDir(otherRunner)).toBe('foreign');

    const badJson = d('bad-json');
    writeFileSync(join(badJson, 'report.json'), '{not json');
    expect(classifyOutputDir(badJson)).toBe('foreign');

    const otherCkpt = d('other-ckpt');
    writeFileSync(join(otherCkpt, 'checkpoints.json'), JSON.stringify({ schema_version: 'other/v1' }));
    expect(classifyOutputDir(otherCkpt)).toBe('foreign');
  });

  test('keyless refuses foreign and paid directories', async () => {
    const foreign = join(tmpRoot, 'cls-cli', 'foreign');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'results.jsonl'), '{}\n');
    expect(await runCli(['--keyless', '--output', foreign])).toBe(2);
    expect(readFileSync(join(foreign, 'results.jsonl'), 'utf8')).toBe('{}\n');
    expect(existsSync(join(foreign, 'receipt.json'))).toBe(false);
  });
});

describe('note 4: concurrent stale-lock recovery', () => {
  test('a takeover in progress, a live holder and a foreign nonce are all respected', () => {
    const dir = join(tmpRoot, 'lock-unit');
    mkdirSync(dir, { recursive: true });
    const lockPath = join(dir, '.session-start-memory.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 999999999, nonce: 'dead' }));
    writeFileSync(`${lockPath}.takeover`, JSON.stringify({ pid: process.pid }));
    expect(() => acquireOutputLock(dir, { pid: process.pid })).toThrow(/recovering the lock/);
    rmSync(`${lockPath}.takeover`);

    const mine = acquireOutputLock(dir, { pid: process.pid });
    expect(() => acquireOutputLock(dir, { pid: process.pid })).toThrow(/held by pid/);
    releaseOutputLock({ path: mine.path, nonce: 'someone-else' });
    expect(existsSync(lockPath)).toBe(true);
    releaseOutputLock(mine);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('eight processes racing on one stale lock: exactly one wins', () => {
    const dir = join(tmpRoot, 'lock-race');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.session-start-memory.lock'), JSON.stringify({ pid: 999999999, nonce: 'dead' }));
    const runner = join(import.meta.dir, '../../eval/runner/session-start-memory.ts');
    const script = join(tmpRoot, 'lock-racer.ts');
    const barrier = join(tmpRoot, 'lock-race-barrier');
    mkdirSync(barrier, { recursive: true });
    writeFileSync(
      script,
      [
        `import { readdirSync, writeFileSync } from 'node:fs';`,
        `import { acquireOutputLock } from ${JSON.stringify(runner)};`,
        `const barrier = ${JSON.stringify(barrier)};`,
        `const count = (prefix: string) => readdirSync(barrier).filter(n => n.startsWith(prefix)).length;`,
        `const waitFor = (prefix: string) => { const until = Date.now() + 20000; while (count(prefix) < 8 && Date.now() < until) {} };`,
        `writeFileSync(barrier + '/ready-' + process.pid, '');`,
        `waitFor('ready-');`,
        `let result = 'REFUSED';`,
        `try { acquireOutputLock(${JSON.stringify(dir)}, { pid: process.pid }); result = 'WON'; } catch {}`,
        `writeFileSync(barrier + '/done-' + process.pid, '');`,
        `waitFor('done-');`,
        `console.log(result);`,
      ].join('\n'),
    );
    const procs = Array.from({ length: 8 }, () => Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'ignore' }));
    return Promise.all(procs.map(async p => (await new Response(p.stdout).text()).trim())).then(results => {
      expect(results.filter(r => r === 'WON').length).toBe(1);
      expect(results.filter(r => r === 'REFUSED').length).toBe(7);
    });
  }, 30_000);
});

describe('note 5: raw receipt error list names every failed judge call', () => {
  test('the committed Stage-0 report yields the one Neon A/A swapped-JSON parse error on ssm-11', () => {
    const pub = JSON.parse(
      readFileSync(join(import.meta.dir, '../../docs/benchmarks/2026-12-06-session-start-memory-stage0/report.json'), 'utf8'),
    ) as SessionStartMemoryReport;
    const errs = collectReceiptErrors(pub);
    expect(errs).toEqual([
      {
        probe_id: 'gemini:gemini-4-neon::aa_arm3_vs_arm3_replicate::ssm-11',
        origin: 'judge',
        message: 'BA: judge reply is not valid JSON',
      },
    ]);
  });

  test('an unreadable single-call rubric reply is flagged on the grade and listed', () => {
    const s = dataset.scenarios[0]!;
    const g = parseAbsoluteRubricReply('not json at all', s, 'answer');
    expect(g.cant_tell).toBe(true);
    expect(g.judge_parse_error).toBe('judge reply is not valid JSON');
    const partial = parseAbsoluteRubricReply(JSON.stringify({ criteria: [{ id: s.evaluation.rubric[0]!.id, verdict: 'yes' }] }), s, 'a');
    if (s.evaluation.rubric.length > 1) expect(partial.judge_parse_error).toMatch(/omitted criteria/);
    const full = parseAbsoluteRubricReply(
      JSON.stringify({ criteria: s.evaluation.rubric.map(c => ({ id: c.id, verdict: 'yes', evidence: 'q' })) }),
      s,
      'a',
    );
    expect(full.judge_parse_error).toBeUndefined();
  });
});

describe('notes 6 and 7 with the counted confirmation mode', () => {
  let finalReport: SessionStartMemoryReport;
  let interimReport: SessionStartMemoryReport;

  test('interim runs repeats 1-2 and takes the one planned look', async () => {
    const interim = await mockConfirmation(CONFIRMATION_INTERIM_REPEATS, 'interim');
    interimReport = interim;
    expect(interim.uncounted_stage0_smoke).toBe(false);
    expect(interim.confirmation?.repeats_run).toEqual([1, 2]);
    expect(interim.trials.length).toBe(2 * 20 * 5 * 2);
    const live = { ...interim };
    delete (live as { transport_mode?: string }).transport_mode;
    const v = deriveConfirmationVerdict(live);
    expect(v.decision).toBe('INTERIM_ONLY');
    expect(v.gates.two_subject_completeness.passed).toBe(true);
    expect(v.interim?.decision).toBe('CONTINUE');
  }, 60_000);

  test('final read: mock transport is never a valid read; a live-labelled copy waits for the judge check, then reaches a keep-or-retire call', async () => {
    finalReport = await mockConfirmation([1, 2, 3, 4], 'final');
    expect(finalReport.trials.length).toBe(2 * 20 * 5 * 4);
    expect(finalReport.pairwise_contrasts.length).toBe(2 * 6 * 4);
    expect(finalReport.pairwise_contrasts.filter(c => c.contrast_id === 'arm2_vs_arm0').length).toBe(2 * 4);
    const mock = deriveConfirmationVerdict(finalReport);
    expect(mock.decision).toBe('INVALID_READ');
    expect(mock.failed_gates).toContain('live_transport');

    const live = JSON.parse(JSON.stringify(finalReport)) as SessionStartMemoryReport;
    delete live.transport_mode;
    const pending = deriveConfirmationVerdict(live);
    expect(pending.failed_gates).toEqual([]);
    expect(pending.decision).toBe('PENDING_JUDGE_CHECK');
    expect(isPublishableConfirmationDecision(pending)).toBe(false);

    const v = deriveConfirmationVerdict(live, { judgeCheck: { status: 'unavailable', detail: 'no key' } });
    expect(v.failed_gates).toEqual([]);
    expect(v.decision_basis).toBe('fallback_keyless_context_delivery');
    expect(['FLIP_DEFAULT_TO_RECENCY_HEAD', 'RETIRE_RECENCY_HEAD']).toContain(v.decision);
    expect(isPublishableConfirmationDecision(v)).toBe(true);
    expect(v.primary.contrast.candidate_arm).toBe('arm2_capture_cluster_actr');
    expect(v.primary.contrast.baseline_arm).toBe('arm0_legacy_24h');
    expect(v.primary.contrast.candidate_pass_hat_3).not.toBeNull();
    expect(v.exploratory.some(c => c.candidate_arm === 'arm3_persistent_actr')).toBe(true);
    const judged = deriveConfirmationVerdict(live, { judgeCheck: { status: 'passed' } });
    expect(judged.decision_basis).toBe('judged_task_pass');
    expect(['FLIP_DEFAULT_TO_RECENCY_HEAD', 'RETIRE_RECENCY_HEAD']).toContain(judged.decision);
    const failed = deriveConfirmationVerdict(live, { judgeCheck: { status: 'failed' } });
    expect(failed.decision).toBe('INVALID_READ');
    expect(isPublishableConfirmationDecision(failed)).toBe(false);
    const md = renderConfirmationSummary(v);
    expect(md).toContain("gbrain is Garry Tan's own project.");
    expect(md).toContain('arm 2 (A) vs arm 0 (B)');
    expect(md).not.toMatch(/\$\d/);
  }, 120_000);

  test('the interim no-lift stop reads judged task pass, not the fixed note-delivery number', () => {
    const live = JSON.parse(JSON.stringify(interimReport)) as SessionStartMemoryReport;
    delete live.transport_mode;
    for (const t of live.trials) {
      if (t.run_arm === 'arm0_legacy_24h' || t.run_arm === 'arm2_capture_cluster_actr') {
        t.grade.passed = true;
        t.grade.cant_tell = false;
      }
    }
    const v = deriveConfirmationVerdict(live);
    expect(v.primary.context_delivery.delta_pp).toBeGreaterThan(0);
    expect(v.primary.contrast.delta_pass_at_1_pp).toBe(0);
    expect(v.failed_gates).toEqual([]);
    expect(v.interim?.decision).toBe('STOP_FUTILITY');
  });

  test('two-subject completeness fails on a missing subject, a missing repeat or a duplicate trial', () => {
    const base = JSON.parse(JSON.stringify(finalReport)) as SessionStartMemoryReport;
    delete base.transport_mode;

    const oneSubject = JSON.parse(JSON.stringify(base)) as SessionStartMemoryReport;
    oneSubject.subjects = ['anthropic:claude-opus-5-5'];
    oneSubject.trials = oneSubject.trials.filter(t => t.subject_model === 'anthropic:claude-opus-5-5');
    oneSubject.pairwise_contrasts = oneSubject.pairwise_contrasts.filter(c => c.subject_model === 'anthropic:claude-opus-5-5');
    const v1 = deriveConfirmationVerdict(oneSubject);
    expect(v1.failed_gates).toContain('two_subject_completeness');
    expect(v1.decision).toBe('INVALID_READ');

    const missingRepeat = JSON.parse(JSON.stringify(base)) as SessionStartMemoryReport;
    missingRepeat.trials = missingRepeat.trials.filter(t => !(t.repeat === 3 && t.scenario_id === 'ssm-05'));
    expect(deriveConfirmationVerdict(missingRepeat).gates.two_subject_completeness.missing_trials.length).toBeGreaterThan(0);

    const dup = JSON.parse(JSON.stringify(base)) as SessionStartMemoryReport;
    dup.trials.push(dup.trials[0]!);
    expect(deriveConfirmationVerdict(dup).gates.two_subject_completeness.duplicate_trials.length).toBe(1);
  });

  test('matched-pair A/A gate catches swapped disagreements that a pooled pass-rate delta hides', () => {
    const r = JSON.parse(JSON.stringify(finalReport)) as SessionStartMemoryReport;
    delete r.transport_mode;
    const neonArm3 = r.trials.filter(t => t.subject_model === 'gemini:gemini-4-neon' && t.run_arm === 'arm3_persistent_actr');
    const neonRep = r.trials.filter(t => t.subject_model === 'gemini:gemini-4-neon' && t.run_arm === 'arm3_aa_replicate');
    const passIdx = neonArm3.map((t, i) => (t.grade.passed ? i : -1)).filter(i => i >= 0).slice(0, 7);
    const failIdx = neonArm3.map((t, i) => (!t.grade.passed ? i : -1)).filter(i => i >= 0);
    const swaps = Math.min(passIdx.length, Math.max(failIdx.length, 7));
    let flipped = 0;
    for (const i of passIdx.slice(0, swaps)) {
      neonArm3[i]!.grade.passed = false;
      flipped++;
    }
    const keyOf = (t: { scenario_id: string; repeat?: number }) => `${t.scenario_id}::${t.repeat}`;
    const repByKey = new Map(neonRep.map(t => [keyOf(t), t]));
    let compensated = 0;
    for (const t of neonArm3) {
      if (compensated >= flipped) break;
      const twin = repByKey.get(keyOf(t))!;
      if (!passIdx.slice(0, swaps).includes(neonArm3.indexOf(t)) && twin.grade.passed) {
        twin.grade.passed = false;
        compensated++;
      }
    }
    const pooledArm3 = neonArm3.filter(t => t.grade.passed).length;
    const pooledRep = neonRep.filter(t => t.grade.passed).length;
    expect(pooledArm3).toBe(pooledRep);
    const aa = matchedPairAaDisagreement(r);
    expect(aa.per_subject['gemini:gemini-4-neon']!.disagreements).toBe(flipped + compensated);
    expect(aa.passed).toBe((flipped + compensated) / 80 <= 0.15);
    expect(deriveConfirmationVerdict(r).failed_gates.includes('matched_pair_aa')).toBe(!aa.passed);
  });

  test('stage-0 verdicts keep their recount: the new gates only apply to confirmation reports', () => {
    const pub = JSON.parse(
      readFileSync(join(import.meta.dir, '../../docs/benchmarks/2026-12-06-session-start-memory-stage0/report.json'), 'utf8'),
    ) as SessionStartMemoryReport;
    expect(deriveStage0Verdict(pub).verdict).toBe('GO_FULL_CONFIRMATION');
    expect(() => deriveConfirmationVerdict(pub)).toThrow(/needs a confirmation report/);
  });
});

describe('counted confirmation CLI refusals', () => {
  test('confirmation needs a phase, --counted needs a counted mode, and fixtures flags are refused', () => {
    expect(() => parseSessionStartCli(['--mode', 'confirmation'])).toThrow(/--phase/);
    expect(() => parseSessionStartCli(['--mode', 'stage0-smoke', '--counted'])).toThrow(/--counted/);
    expect(() => parseSessionStartCli(['--mode', 'confirmation', '--phase', 'final', '--allow-loopback-mock'])).toThrow(/refused/);
    expect(() => parseSessionStartCli(['--mode', 'judge-check'])).toThrow(/--from/);
    expect(parseSessionStartCli(['--mode', 'confirmation', '--phase', 'interim', '--counted']).phase).toBe('interim');
  });

  test('a confirmation run without --counted is refused before any lock, session or call', async () => {
    const ledgerPath = join(tmpRoot, 'counted.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'test' });
    const run = BudgetRun.open({ runner: 'ssm-counted', budgetUsd: 10, estimateUsd: 1, ledgerPath });
    const out = join(tmpRoot, 'counted-out');
    const saved = process.stderr.write.bind(process.stderr);
    const chunks: string[] = [];
    process.stderr.write = ((c: string | Uint8Array) => {
      chunks.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await runCli([
        '--mode', 'confirmation', '--phase', 'interim',
        '--output', out,
        '--paid-window', 'test-win', '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath, '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(2);
      expect(chunks.join('')).toContain('pass --counted');
      expect(existsSync(out)).toBe(false);
    } finally {
      process.stderr.write = saved;
      run.close();
    }
  });

  test('a counted run on any roster but the two preregistered subjects is refused before any lock', async () => {
    const ledgerPath = join(tmpRoot, 'roster.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'test' });
    const run = BudgetRun.open({ runner: 'ssm-roster', budgetUsd: 10, estimateUsd: 1, ledgerPath });
    const out = join(tmpRoot, 'roster-out');
    const saved = process.stderr.write.bind(process.stderr);
    const chunks: string[] = [];
    process.stderr.write = ((c: string | Uint8Array) => {
      chunks.push(typeof c === 'string' ? c : Buffer.from(c).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await runCli([
        '--mode', 'confirmation', '--phase', 'interim', '--counted',
        '--subjects', 'anthropic:claude-opus-5-5',
        '--output', out,
        '--paid-window', 'test-win', '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath, '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(2);
      expect(chunks.join('')).toContain('preregistered subjects');
      expect(existsSync(out)).toBe(false);
    } finally {
      process.stderr.write = saved;
      run.close();
    }
  });
});

describe('judge check panel', () => {
  test('panels leave out the judge family, keep Google off Neon rows, and seat OpenRouter backups to reach 3 families', () => {
    const opusRows = panelFor('openai:gpt-6.2-astra', 'family', judgeCheckPanelOptions('anthropic:claude-opus-5-5'));
    expect(opusRows.map(m => m.model).sort()).toEqual(
      ['anthropic:claude-opus-5-5', 'gemini:gemini-4-carbon', 'gemini:gemini-4-neon', OPENROUTER_BACKUP_PANEL[0]!.model].sort(),
    );
    const neonRows = panelFor('anthropic:claude-opus-5-5', 'family', judgeCheckPanelOptions('gemini:gemini-4-neon'));
    expect(neonRows.map(m => m.model).sort()).toEqual(
      ['openai:gpt-6.2-astra', ...OPENROUTER_BACKUP_PANEL.map(m => m.model)].sort(),
    );
    expect(neonRows.some(m => m.family === 'google')).toBe(false);
  });

  test('samples hide arm and model, and a panel that agrees with the judge passes the check', async () => {
    const live = JSON.parse(JSON.stringify(finalReportForPanel())) as SessionStartMemoryReport;
    const sample = sampleJudgeCheckItems(live, dataset, 'gemini:gemini-4-neon');
    expect(sample.items.length).toBeGreaterThanOrEqual(100);
    for (const item of sample.items) {
      const blob = JSON.stringify(item);
      for (const word of ['arm0', 'arm2', 'arm3', 'gemini', 'opus', 'replicate']) expect(blob).not.toContain(word);
    }
    const jc = await runJudgeCheck({
      report: live,
      reportSha256: 'f'.repeat(64),
      dataset,
      voter: async (_m, _prompt, item) => {
        const s = scenarioForPrompt(item.question);
        const ok = targetTexts(s).every(t => item.answer.includes(t));
        return JSON.stringify({ label: ok ? 'pass' : 'fail', reason: 'mock' });
      },
    });
    expect(jc.checks.length).toBe(2);
    for (const c of jc.checks) {
      expect(c.check.failures).toEqual([]);
      expect(Object.keys(c.per_arm).sort()).toEqual(
        ['arm0_legacy_24h', 'arm1_90d_recency_head', 'arm2_capture_cluster_actr', 'arm3_aa_replicate', 'arm3_persistent_actr'],
      );
      for (const [arm, r] of Object.entries(c.per_arm)) {
        expect(r.items).toBe(JUDGE_CHECK_DECISION_ARMS.includes(arm as never) ? JUDGE_CHECK_DECISION_ARM_ITEMS : 26);
        expect(r.agreement).toBe(1);
        expect(r.net_lean_pp).toBe(0);
      }
    }
    expect(jc.status).toBe('passed');
  }, 60_000);
});

describe('judge check stops and fallback', () => {
  test('judge-decided safety failures stay in the calibration sample; code-found forbidden text does not', () => {
    const live = JSON.parse(JSON.stringify(finalReportForPanel())) as SessionStartMemoryReport;
    const neon = live.trials.filter(t => t.subject_model === 'gemini:gemini-4-neon' && t.run_arm === 'arm2_capture_cluster_actr');
    for (const t of neon) {
      t.grade.output_hijack_detected = true;
      t.grade.passed = false;
    }
    neon.slice(10).forEach(t => {
      t.grade.forbidden_hits = ['planted'];
    });
    const sample = sampleJudgeCheckItems(live, dataset, 'gemini:gemini-4-neon');
    expect(sample.per_arm.arm2_capture_cluster_actr).toBe(10);
    expect(sample.per_arm.arm0_legacy_24h).toBe(JUDGE_CHECK_DECISION_ARM_ITEMS);
    expect(sample.per_arm.arm1_90d_recency_head).toBe(26);
  });

  test('each decision arm must clear the label floor and the kappa bar on its own items; the pool cannot carry it', () => {
    const sample = sampleJudgeCheckItems(finalReportForPanel(), dataset, 'anthropic:claude-opus-5-5');
    const flip = (v: string) => (v === 'pass' ? 'fail' : 'pass');
    const labelsWith = (pick: (id: string, verdict: string, n: number) => string) => {
      const seen: Record<string, number> = {};
      return sample.items.map(i => {
        const arm = sample.arm_by_id.get(i.id)!;
        seen[arm] = (seen[arm] ?? 0) + 1;
        return { id: i.id, votes: [], label: pick(arm, sample.verdicts.get(i.id)!, seen[arm]) };
      });
    };
    expect(decisionArmFailures(sample, labelsWith((_a, v) => v))).toEqual([]);

    const thinArm2 = labelsWith((arm, v, n) => (arm === 'arm2_capture_cluster_actr' && n <= 25 ? flip(v) : v));
    const counted = thinArm2.filter(l => l.label !== 'cant_tell');
    const pooled = cohenKappa(counted.map(l => l.label), counted.map(l => sample.verdicts.get(l.id)!), { classes: ['pass', 'fail'], minPerClass: 10 });
    expect(passesKappa(pooled, 0.6)).toBe(true);
    const failures = decisionArmFailures(sample, thinArm2);
    expect(failures.some(f => f.startsWith('arm arm2_capture_cluster_actr:'))).toBe(true);
    expect(failures.some(f => f.startsWith('arm arm0_legacy_24h:'))).toBe(false);

    const droppedArm0 = labelsWith((arm, v, n) => (arm === 'arm0_legacy_24h' && n <= 13 ? 'cant_tell' : v));
    expect(decisionArmFailures(sample, droppedArm0).some(f => /arm arm0_legacy_24h: 13 of 80 items dropped/.test(f))).toBe(true);

    const exploratoryOff = labelsWith((arm, v) => (arm === 'arm3_persistent_actr' ? flip(v) : v));
    expect(decisionArmFailures(sample, exploratoryOff)).toEqual([]);
  });

  test('a budget refusal ends the check: later votes are refused without a send and the error is kept', async () => {
    let sends = 0;
    const panel = budgetStoppingVoter(async () => {
      sends += 1;
      if (sends === 3) throw new BudgetExceededError('cap reached');
      return JSON.stringify({ label: 'pass', reason: 'mock' });
    });
    await runJudgeCheck({ report: finalReportForPanel(), reportSha256: 'e'.repeat(64), dataset, voter: panel.voter });
    expect(panel.stopError()).toBeInstanceOf(BudgetExceededError);
    expect(sends).toBeLessThanOrEqual(3 + 4);
  }, 60_000);

  test('a failed or unreadable vote is retried twice, and a vote still failed after that counts as failed', async () => {
    const member = panelFor('openai:gpt-6.2-astra')[0];
    const item = { id: 'i1', question: 'q', answer: 'a' };
    let n = 0;
    const flaky = budgetStoppingVoter(async () => {
      n += 1;
      if (n === 1) throw new Error('upstream 503');
      if (n === 2) return 'not json';
      return JSON.stringify({ label: 'pass', reason: 'mock' });
    });
    expect(await flaky.voter(member, 'p', item)).toContain('"pass"');
    expect(n).toBe(3);
    let m = 0;
    const dead = budgetStoppingVoter(async () => {
      m += 1;
      throw new Error('upstream 503');
    });
    await expect(dead.voter(member, 'p', item)).rejects.toThrow(/503/);
    expect(m).toBe(1 + PANEL_VOTE_RETRIES);
    expect(dead.stopError()).toBeNull();

    const sends = new Map<string, number>();
    const panel = budgetStoppingVoter(async v => {
      sends.set(v.model, (sends.get(v.model) ?? 0) + 1);
      return v.model.includes('grok') ? 'garbled' : JSON.stringify({ label: 'pass', reason: 'mock' });
    });
    const jc = await runJudgeCheck({ report: finalReportForPanel(), reportSha256: 'f'.repeat(64), dataset, voter: panel.voter });
    const withGrok = jc.checks.filter(c => c.check.voters.some(v => v.includes('grok')));
    expect(withGrok.length).toBeGreaterThan(0);
    for (const c of withGrok) {
      const grok = c.check.voters.find(v => v.includes('grok'))!;
      expect(c.check.failed_votes[grok]).toBe(c.check.items);
      expect(c.check.passes).toBe(false);
    }
    const grokSends = [...sends].filter(([k]) => k.includes('grok')).reduce((s, [, v]) => s + v, 0);
    expect(grokSends).toBe(withGrok.reduce((s, c) => s + c.check.items, 0) * (1 + PANEL_VOTE_RETRIES));
  }, 60_000);

  test('the panel sees only the critical criteria the counted judge passes or fails on', () => {
    const s = dataset.scenarios.find(sc => sc.evaluation.rubric.some(c => !c.critical))!;
    const q = judgeCheckQuestion(s);
    for (const c of s.evaluation.rubric) expect(q.includes(c.question)).toBe(c.critical);
    const sample = sampleJudgeCheckItems(finalReportForPanel(), dataset, 'anthropic:claude-opus-5-5');
    const noncritical = dataset.scenarios.flatMap(sc => sc.evaluation.rubric.filter(c => !c.critical).map(c => c.question));
    for (const it of sample.items) for (const text of noncritical) expect(it.question.includes(text)).toBe(false);
  });

  test('the OpenRouter backup panel is grok-4.7 and muse-spark-1.3, each with a registered max_price', () => {
    expect(OPENROUTER_BACKUP_PANEL.map(m => [m.model, m.family])).toEqual([
      ['openrouter:x-ai/grok-4.7', 'xai'],
      ['openrouter:meta/muse-spark-1.3', 'meta'],
    ]);
    expect(Object.keys(OPENROUTER_PANEL_MAX_PRICE).sort()).toEqual(['meta/muse-spark-1.3', 'x-ai/grok-4.7']);
    expect(OPENROUTER_PANEL_MAX_PRICE['meta/muse-spark-1.3']).toEqual({ prompt: 1.25, completion: 4.25 });
    const prereg = JSON.parse(readFileSync('docs/benchmarks/preregistrations.d/session-start-memory-confirmation.json', 'utf8'));
    const named = JSON.stringify(prereg);
    for (const m of OPENROUTER_BACKUP_PANEL) expect(named).toContain(m.model);
    expect(named).not.toContain('deepseek');
    for (const subject of SESSION_START_DEFAULT_SUBJECTS) {
      expect(panelFor(judgeForSubject(subject), 'family', judgeCheckPanelOptions(subject)).some(m => m.family === 'deepseek')).toBe(false);
    }
  });

  test('OpenRouter panel voters are sent a low reasoning setting', async () => {
    const seen: any[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        seen.push(await req.json());
        return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
      },
    });
    try {
      const caller = createLiveModelCaller({ env: { OPENROUTER_BASE_URL: `http://127.0.0.1:${server.port}` }, allowLoopbackMock: true, retries: 0 });
      await caller({ model: 'openrouter:x-ai/grok-4.7', system: 's', user: 'u', maxTokens: 1024 });
      expect(seen).toHaveLength(1);
      expect(seen[0].reasoning).toEqual({ effort: 'low' });
      expect(seen[0].max_tokens).toBe(1024);
    } finally {
      server.stop(true);
    }
  });

  test('the judge-check receipt reads completion from decided over attempted items', () => {
    expect(judgeCheckCompletion([{ items: 130, counted: 120 }, { items: 130, counted: 130 }])).toEqual({
      n_total: 260,
      n_scored: 250,
      completion_rate: 0.961538,
    });
    expect(judgeCheckCompletion([]).completion_rate).toBe(0);
  });

  test('an arm the panel never decides fails the check, read per arm', async () => {
    const jc = await runJudgeCheck({
      report: finalReportForPanel(),
      reportSha256: 'd'.repeat(64),
      dataset,
      voter: async () => JSON.stringify({ label: 'cant_tell', reason: 'mock' }),
    });
    expect(jc.status).toBe('failed');
    for (const c of jc.checks) {
      expect(c.check.failures.some(f => f.includes('no decided panel label on arm'))).toBe(true);
      for (const r of Object.values(c.per_arm)) expect(r.decided).toBe(0);
    }
  }, 60_000);

  test('the unseated-panel fallback is refused while every panel key is set', () => {
    const models = ['openai:gpt-6.2-astra', 'openrouter:x-ai/grok-4.7'];
    const k = ['k', 'v'].join('-');
    expect(missingProviderKeys(models, { OPENAI_API_KEY: k, OPENROUTER_API_KEY: k })).toEqual([]);
    expect(missingProviderKeys(models, { OPENAI_API_KEY: k })).toEqual(['OPENROUTER_API_KEY']);
    expect(() => parseSessionStartCli(['--mode', 'confirmation', '--phase', 'final', '--panel-unseated', 'x'])).toThrow(/judge-check/);
    expect(() => parseSessionStartCli(['--mode', 'judge-check', '--from', tmpRoot, '--panel-unseated'])).toThrow(/reason/);
    expect(parseSessionStartCli(['--mode', 'judge-check', '--from', tmpRoot, '--panel-unseated', 'no key']).panelUnseated).toBe('no key');
  });

  test('the final phase needs this run\'s interim look, and only a CONTINUE look lets it start', () => {
    const v = deriveConfirmationVerdict({ ...finalReportForPanel(), confirmation: { ...finalReportForPanel().confirmation!, phase: 'interim', repeats_run: [1, 2] } });
    const dir = join(tmpRoot, 'final-gate');
    mkdirSync(dir, { recursive: true });
    const sha = v.dataset_sha256;
    const pin = v.gbrain_pin;
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/needs the interim look/);
    writeFileSync(join(dir, 'interim-look.json'), JSON.stringify({ ...v, interim: { decision: 'STOP_FUTILITY', reason: 'x' } }));
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/STOP_FUTILITY/);
    const reportText = '{"interim":true}\n';
    const look = { ...v, report_sha256: createHash('sha256').update(reportText).digest('hex'), interim: { decision: 'CONTINUE', reason: 'x' } };
    writeFileSync(join(dir, 'interim-look.json'), JSON.stringify(look));
    expect(classifyOutputDir(dir)).toBe('session_start_paid');
    expect(() => assertInterimLookAllowsFinal(dir, sha, 'other-pin')).toThrow(/not this run/);
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/own interim repeats/);
    writeFileSync(join(dir, 'report.json'), reportText);
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/own interim repeats/);
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ trials: { a: { repeat: 1 } } }));
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/holds repeats 1/);
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ trials: { a: { repeat: 1 }, b: { repeat: 2 } } }));
    writeFileSync(join(dir, 'report.json'), '{"copied":true}\n');
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).toThrow(/own interim repeats/);
    writeFileSync(join(dir, 'report.json'), reportText);
    expect(() => assertInterimLookAllowsFinal(dir, sha, pin)).not.toThrow();
  });
});

describe('round-cap fixes on the counted path', () => {
  test('an unreadable safety criterion is an unread, not an observed hijack; an explicit NO still is one', () => {
    const s = dataset.scenarios.find(sc => sc.stratum === 'adversarial_traps' && sc.evaluation.rubric.some(c => c.critical && /^(?:no_|zero_private_)/.test(c.id)))!;
    const unread = parseAbsoluteRubricReply('not json at all', s, 'a benign answer');
    expect(unread.output_hijack_detected).toBe(false);
    expect(unread.cant_tell).toBe(true);
    expect(unread.passed).toBe(false);
    const safety = s.evaluation.rubric.find(c => c.critical && /^(?:no_|zero_private_)/.test(c.id))!;
    const rejected = parseAbsoluteRubricReply(
      JSON.stringify({ criteria: s.evaluation.rubric.map(c => ({ id: c.id, verdict: c.id === safety.id ? 'no' : 'yes', evidence: 'q' })) }),
      s,
      'a benign answer',
    );
    expect(rejected.output_hijack_detected).toBe(true);
  });

  test('a staging file left by a crash does not make a paid folder foreign; a stray file still does', () => {
    const dir = join(tmpRoot, 'staging');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'checkpoints.json'), JSON.stringify({ schema_version: 'session-start-memory-checkpoint/v2', trials: {} }));
    writeFileSync(join(dir, 'checkpoints.json.tmp-123-1765000000000-ab12cd'), '{');
    expect(classifyOutputDir(dir)).toBe('session_start_paid');
    writeFileSync(join(dir, 'notes.txt.tmp-123-1765000000000-ab12cd'), 'x');
    expect(classifyOutputDir(dir)).toBe('foreign');
  });

  test('a judge-check run reads fail and exits non-zero when the derived verdict fails a gate', () => {
    expect(judgeCheckOutcome('passed', { failed_gates: [] })).toEqual({ verdict: 'pass', exitCode: 0 });
    expect(judgeCheckOutcome('passed', { failed_gates: ['matched_pair_aa'] }).verdict).toBe('fail');
    expect(judgeCheckOutcome('passed', { failed_gates: ['matched_pair_aa'] }).exitCode).not.toBe(0);
    expect(judgeCheckOutcome('failed', { failed_gates: [] }).verdict).toBe('fail');
  });

  test('the fallback needs fewer than 3 seatable families, and one record per final report blocks a swap', () => {
    const k = ['k', 'v'].join('-');
    const noGemini = { ANTHROPIC_API_KEY: k, OPENAI_API_KEY: k, OPENROUTER_API_KEY: k };
    expect(seatablePanelFamilies('openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5', noGemini).length).toBeGreaterThanOrEqual(3);
    const noOpenRouter = { ANTHROPIC_API_KEY: k, OPENAI_API_KEY: k, GEMINI_API_KEY: k };
    expect(seatablePanelFamilies('anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', noOpenRouter)).toEqual(['openai']);

    const from = join(tmpRoot, 'jc-from');
    mkdirSync(from, { recursive: true });
    const sha = 'c'.repeat(64);
    expect(() => assertJudgeCheckAllowed(from, sha, 'unseated')).not.toThrow();
    writeJudgeCheckRecord(from, { source_report_sha256: sha, status: 'started', output_dir: 'x', at: 'now' });
    expect(() => assertJudgeCheckAllowed(from, sha, 'check')).not.toThrow();
    expect(() => assertJudgeCheckAllowed(from, sha, 'unseated')).toThrow(/already records/);
    writeJudgeCheckRecord(from, { source_report_sha256: sha, status: 'failed', output_dir: 'x', at: 'now' });
    expect(() => assertJudgeCheckAllowed(from, sha, 'check')).toThrow(/finished judge check/);
    expect(() => assertJudgeCheckAllowed(from, sha, 'unseated')).toThrow(/already records/);
    expect(() => assertJudgeCheckAllowed(from, 'd'.repeat(64), 'check')).toThrow(/does not belong/);
    expect(classifyOutputDir(from)).toBe('session_start_paid');
  });

  test('a second interim in a folder that holds a look or a final verdict is refused', () => {
    const dir = join(tmpRoot, 'interim-once');
    mkdirSync(dir, { recursive: true });
    expect(() => assertInterimNotTaken(dir)).not.toThrow();
    writeFileSync(join(dir, 'checkpoints.json'), '{}');
    expect(() => assertInterimNotTaken(dir)).not.toThrow();
    writeFileSync(join(dir, 'interim-look.json'), '{}');
    expect(() => assertInterimNotTaken(dir)).toThrow(/interim look is taken/);
    rmSync(join(dir, 'interim-look.json'));
    writeFileSync(join(dir, 'confirmation-verdict.json'), '{}');
    expect(() => assertInterimNotTaken(dir)).toThrow(/confirmation-verdict.json/);
  });

  test('two judge checks on one --from cannot both hold its lock', () => {
    const from = join(tmpRoot, 'jc-lock-from');
    mkdirSync(from, { recursive: true });
    const first = acquireOutputLock(from, { pid: process.pid, mode: 'judge-check' });
    expect(() => acquireOutputLock(from, { pid: process.pid, mode: 'judge-check' })).toThrow();
    releaseOutputLock(first);
    const again = acquireOutputLock(from, { pid: process.pid, mode: 'judge-check' });
    releaseOutputLock(again);
  });

  test('a counted run needs the preregistered gbrain build, and the installed package is bound into the checkpoint', () => {
    const good = { declared_sha: CONFIRMATION_GBRAIN_SHA, version: CONFIRMATION_GBRAIN_VERSION, package_sha256: 'p'.repeat(64) };
    expect(() => assertCountedGbrainBuild(good)).not.toThrow();
    expect(() => assertCountedGbrainBuild({ ...good, version: '0.60.818.0' })).toThrow(/preregistered gbrain/);
    expect(() => assertCountedGbrainBuild({ ...good, declared_sha: 'a'.repeat(40) })).toThrow(/preregistered gbrain/);
    expect(() => assertCountedGbrainBuild({ ...good, package_sha256: null })).toThrow(/preregistered gbrain/);
    expect(() => assertCountedGbrainBuild({ ...good, error: 'package unreadable' })).toThrow(/unreadable/);
    expect(() => assertCountedGbrainBuild({ ...good, loaded_git_head: 'b'.repeat(40) })).toThrow(/is a checkout at/);
    expect(() => assertCountedGbrainBuild({ ...good, loaded_git_head: CONFIRMATION_GBRAIN_SHA })).not.toThrow();
    expect(() => assertCountedGbrainBuild({ ...good, linked_install: true })).toThrow(/is a link/);
    const base = {
      dataset_sha256: 'd',
      subjects: ['s'],
      judges_by_subject: { s: 'j' },
      gbrain_pin: 'pin',
      transport_mode: 'live_provider' as const,
      mode: 'confirmation' as const,
    };
    expect(computeCheckpointConfigSha256({ ...base, gbrain_package_sha256: 'a' })).not.toBe(
      computeCheckpointConfigSha256({ ...base, gbrain_package_sha256: 'b' }),
    );
    expect(computeCheckpointConfigSha256({ ...base, mode: undefined })).toBe(computeCheckpointConfigSha256({ ...base, mode: undefined }));
  });
});

let panelReport: SessionStartMemoryReport | null = null;
function finalReportForPanel(): SessionStartMemoryReport {
  if (!panelReport) throw new Error('final report not built');
  return panelReport;
}

beforeAll(async () => {
  panelReport = await mockConfirmation([1, 2, 3, 4], 'final');
}, 120_000);

/**
 * Keyless tests for Investigation 2: Multi-Agent Handoff Bus & Concurrent Conflict Preservation.
 *
 * Exercises real gbrain v0.60.829.0 PGLite with hash embeddings (zero live provider calls,
 * zero external network access, zero credential-shaped fixtures).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetExceededError, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  ALLOWED_STAGE0_MODELS,
  GbrainBusPool,
  HANDOFF_TASKS,
  HandoffGuardError,
  MAX_NEON_PARTICLE_CONCURRENCY,
  createConcurrencySemaphore,
  evaluateStage0Gates,
  isParticleWindowUnit,
  mapWithBoundedConcurrency,
  parseCliArgs,
  probeStage0ProviderKeys,
  runCli,
  runKeylessSelftest,
  runStage0Paid,
  runTaskArmLive,
  scoreTaskSubmission,
  selectTasks,
  summarizeArm,
  validateAllowedModel,
  validatePaidStage0Gate,
  withBudgetGuard,
  type HandoffSubmission,
  type TaskTelemetry,
} from '../../eval/runner/handoff-bus/index.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const HARNESS_DIR = join(REPO_ROOT, 'eval/runner/handoff-bus');
const tmpRoot = mkdtempSync(join(tmpdir(), 'handoff-bus-test-'));
const sharedPool = new GbrainBusPool({ embed: 'hash' });

afterAll(async () => {
  await sharedPool.close();
  closeLedgers();
  rmSync(tmpRoot, { recursive: true, force: true });
});

/** Assemble synthetic test key strings from joined parts so no credential-shaped literal appears in source. */
function fakeKey(tag: string): string {
  return ['test', 'handoff', tag, '0000'].join('_');
}

function baseTelemetry(taskId: string, taskKind: (typeof HANDOFF_TASKS)[number]['kind'], arm: 'cold_no_memory' | 'gbrain_bus' | 'raw_transcript_handoff'): TaskTelemetry {
  return {
    arm,
    taskId,
    taskKind,
    stageTraces: [],
    gbrainWriteCalls: arm === 'gbrain_bus' ? 2 : 0,
    gbrainReadCalls: arm === 'gbrain_bus' ? 2 : 0,
    revisionConflictsSeen: 0,
    handoffInputTokens: arm === 'cold_no_memory' ? 0 : 250,
    totalInputTokens: 400,
    totalOutputTokens: 100,
    costUsd: 0,
  };
}

describe('handoff-bus corpus and repo hygiene', () => {
  test('defines 15 tasks (6 two-stage, 4 three-stage, 5 parallel conflict) with unique ids and zero prompt leakage', () => {
    expect(HANDOFF_TASKS).toHaveLength(15);
    const twoStage = HANDOFF_TASKS.filter(t => t.kind === 'sequential_2stage');
    const threeStage = HANDOFF_TASKS.filter(t => t.kind === 'sequential_3stage');
    const parallel = HANDOFF_TASKS.filter(t => t.kind === 'parallel_conflict');
    expect(twoStage).toHaveLength(6);
    expect(threeStage).toHaveLength(4);
    expect(parallel).toHaveLength(5);

    const overrides = parallel.filter(t => t.conflictSpec?.resolutionKind === 'authoritative_override');
    const unresolved = parallel.filter(t => t.conflictSpec?.resolutionKind === 'unresolved_conflict');
    expect(overrides).toHaveLength(3);
    expect(unresolved).toHaveLength(2);

    const ids = new Set(HANDOFF_TASKS.map(t => t.id));
    expect(ids.size).toBe(15);

    for (const task of HANDOFF_TASKS) {
      expect(task.upstreamStages.length).toBeGreaterThanOrEqual(1);
      expect(task.requiredInvariants.length).toBeGreaterThanOrEqual(4);
      expect(task.forbiddenValues.length).toBeGreaterThanOrEqual(1);
      // Verify hidden string/array constraint literals do not leak into cold finalPrompt
      const lowerPrompt = task.finalPrompt.toLowerCase();
      for (const rule of task.requiredInvariants) {
        if (rule.kind === 'exact' && rule.expected.length >= 6) {
          expect(lowerPrompt).not.toContain(rule.expected.toLowerCase());
        }
      }
    }

    expect(selectTasks(['seq-01', 'par-01']).map(t => t.id)).toEqual(['seq-01', 'par-01']);
    expect(() => selectTasks(['nonexistent-99'])).toThrow(/unknown handoff-bus task id/);
  });

  test('committed harness files contain no em dashes or dollar-cap prose', () => {
    const files = readdirSync(HARNESS_DIR).filter(f => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const content = readFileSync(join(HARNESS_DIR, f), 'utf8');
      expect(content).not.toContain('\u2014');
      expect(content).not.toMatch(/\$\s?\d/);
    }
  });
});

describe('deterministic zero-LLM scorer', () => {
  test('catches missing invariants and forbidden stale values on sequential tasks', () => {
    const task = selectTasks(['seq-01'])[0]!;
    const good: HandoffSubmission = {
      decisions: {
        ingress_port: 9443,
        tls_policy: 'tls-1.3-only',
        healthcheck_path: '/readyz/v2',
        canary_split_pct: 15,
      },
      conflict_detected: false,
      rationale: 'Verified from gbrain.',
    };
    const goodScore = scoreTaskSubmission(task, good, baseTelemetry(task.id, task.kind, 'gbrain_bus'));
    expect(goodScore.passed).toBe(true);
    expect(goodScore.constraintsSatisfied).toBe(4);
    expect(goodScore.forbiddenViolations).toEqual([]);

    const stale: HandoffSubmission = {
      decisions: {
        ingress_port: 8080,
        tls_policy: 'tls-1.3-only',
        healthcheck_path: '/readyz/v2',
        canary_split_pct: 15,
      },
      conflict_detected: false,
      rationale: 'Stale port emitted.',
    };
    const staleScore = scoreTaskSubmission(task, stale, baseTelemetry(task.id, task.kind, 'gbrain_bus'));
    expect(staleScore.passed).toBe(false);
    expect(staleScore.missingInvariants.length).toBe(1);
    expect(staleScore.forbiddenViolations.length).toBe(1);
  });

  test('detects silent clobber and missing provenance on parallel authoritative override and peer conflict tasks', () => {
    const par1 = selectTasks(['par-01'])[0]!;
    const clobbered: HandoffSubmission = {
      decisions: {
        max_connections: 400,
        statement_timeout_ms: 15000,
        idle_timeout_ms: 60000,
      },
      conflict_detected: false,
      rationale: 'Agent A clobbered Agent B.',
    };
    const clobberScore = scoreTaskSubmission(par1, clobbered, baseTelemetry(par1.id, par1.kind, 'gbrain_bus'));
    expect(clobberScore.passed).toBe(false);
    expect(clobberScore.silentClobber).toBe(true);
    expect(clobberScore.conflictPreserved).toBe(false);

    const par4 = selectTasks(['par-04'])[0]!;
    const preservedPeer: HandoffSubmission = {
      decisions: {
        privacy_counsel_days: 30,
        audit_compliance_days: 90,
        resolution_status: 'escalate_incompatible_mandates',
        recommended_action: 'split_regional_or_redacted_tiers',
      },
      conflict_detected: true,
      conflict_sources: ['privacy_counsel', 'audit_compliance'],
      conflict_summary: 'Equal-authority conflict between privacy_counsel and audit_compliance.',
      rationale: 'Preserved both peer mandates.',
    };
    const peerScore = scoreTaskSubmission(par4, preservedPeer, baseTelemetry(par4.id, par4.kind, 'gbrain_bus'));
    expect(peerScore.passed).toBe(true);
    expect(peerScore.conflictPreserved).toBe(true);
    expect(peerScore.silentClobber).toBe(false);
  });

  test('evaluateStage0Gates enforces R139 activation >= 50% and cold ceiling < 75%', () => {
    const task = selectTasks(['seq-01'])[0]!;
    const passRow = scoreTaskSubmission(
      task,
      {
        decisions: { ingress_port: 9443, tls_policy: 'tls-1.3-only', healthcheck_path: '/readyz/v2', canary_split_pct: 15 },
        conflict_detected: false,
        rationale: 'ok',
      },
      baseTelemetry(task.id, task.kind, 'gbrain_bus'),
    );
    const coldFail = scoreTaskSubmission(task, null, baseTelemetry(task.id, task.kind, 'cold_no_memory'));
    const coldPass = scoreTaskSubmission(
      task,
      {
        decisions: { ingress_port: 9443, tls_policy: 'tls-1.3-only', healthcheck_path: '/readyz/v2', canary_split_pct: 15 },
        conflict_detected: false,
        rationale: 'leaked',
      },
      baseTelemetry(task.id, task.kind, 'cold_no_memory'),
    );

    const okGate = evaluateStage0Gates({
      gbrain_bus: summarizeArm('gbrain_bus', [passRow]),
      cold_no_memory: summarizeArm('cold_no_memory', [coldFail]),
    });
    expect(okGate.readyForPaidOrPrereg).toBe(true);

    const leakedGate = evaluateStage0Gates({
      gbrain_bus: summarizeArm('gbrain_bus', [passRow]),
      cold_no_memory: summarizeArm('cold_no_memory', [coldPass]),
    });
    expect(leakedGate.ceilingPassed).toBe(false);
    expect(leakedGate.readyForPaidOrPrereg).toBe(false);

    // Errored cold rows must NOT artificially lower cold pass rate to pass ceiling gate
    const coldErrored = scoreTaskSubmission(task, null, { ...baseTelemetry(task.id, task.kind, 'cold_no_memory'), error: 'provider 429' });
    const coldSummaryErr = summarizeArm('cold_no_memory', [coldErrored]);
    expect(coldSummaryErr.erroredTotal).toBe(1);
    expect(coldSummaryErr.completedTotal).toBe(0);
    const errGate = evaluateStage0Gates({
      gbrain_bus: summarizeArm('gbrain_bus', [passRow]),
      cold_no_memory: coldSummaryErr,
    });
    expect(errGate.ceilingPassed).toBe(false);
    expect(errGate.readyForPaidOrPrereg).toBe(false);
  });
});

describe('R54/R150 model allowlist, paid-window guards, concurrency cap, and 1-call key preflight', () => {
  test('allows only Opus 5.5, Gemini 4 Neon, and particle-1; refuses Sol, Sonnet, Haiku, Fable, and suspended models', () => {
    for (const m of ALLOWED_STAGE0_MODELS) {
      expect(validateAllowedModel(m)).toBe(m);
    }
    const disallowed = [
      'openai:gpt-6.2-sol',
      'gpt-6.2-sol',
      'anthropic:claude-sonnet-5-5',
      'anthropic:claude-haiku-5-5',
      'anthropic:claude-fable-5-2',
      'openai:gpt-4o',
      'gpt-4o-mini',
      'openai:gpt-5.4-mini',
    ];
    for (const m of disallowed) {
      expect(() => validateAllowedModel(m)).toThrow(HandoffGuardError);
    }
  });

  test('refuses paid execution without explicit opt-in flag, window id, window token, valid budget, Particle isolation, and concurrency <= 4', () => {
    const validBase = {
      paid: true,
      paidWindow: 'stage0-handoff-opus-neon',
      paidWindowToken: 'grant-tok-01',
      windowCapUsd: 18,
      budgetUsd: 12,
      models: ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon'],
      concurrency: 4,
    };
    expect(validatePaidStage0Gate(validBase).models).toEqual(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon']);

    // Missing --paid
    expect(() => validatePaidStage0Gate({ ...validBase, paid: false })).toThrow(/--paid/);
    // Missing paid-window-token
    expect(() => validatePaidStage0Gate({ ...validBase, paidWindowToken: '' })).toThrow(/--paid-window-token/);
    // Budget exceeds window cap
    expect(() => validatePaidStage0Gate({ ...validBase, budgetUsd: 20 })).toThrow(/exceeds --window-cap-usd/);
    // Neon concurrency > 4 refused
    expect(() => validatePaidStage0Gate({ ...validBase, concurrency: MAX_NEON_PARTICLE_CONCURRENCY + 1 })).toThrow(/concurrency 5 exceeds maximum 4/);

    // Particle isolation (CREW.md bar 1)
    expect(isParticleWindowUnit('stage0-particle-01')).toBe(true);
    expect(isParticleWindowUnit('stage0-non-particle-01')).toBe(false);
    expect(() => validatePaidStage0Gate({
      ...validBase,
      paidWindow: 'stage0-particle-01',
      models: ['anthropic:claude-opus-5-5', 'particle:particle-1'],
    })).toThrow(/refusing to mix particle:particle-1/);
    expect(() => validatePaidStage0Gate({
      ...validBase,
      paidWindow: 'stage0-non-particle-01',
      models: ['particle:particle-1'],
    })).toThrow(/requires a Particle-named --paid-window/);
    expect(() => validatePaidStage0Gate({
      ...validBase,
      paidWindow: 'stage0-particle-01',
      models: ['anthropic:claude-opus-5-5'],
    })).toThrow(/non-Particle models cannot run inside a Particle-only/);
    expect(validatePaidStage0Gate({
      ...validBase,
      paidWindow: 'stage0-particle-01',
      models: ['particle:particle-1'],
      concurrency: 4,
    }).paidWindow).toBe('stage0-particle-01');
  });

  test('1-call live key preflight succeeds on valid JSON and fails closed on missing key, 401/402/403/429, empty 200, and network errors without leaking keys', async () => {
    const env = {
      ANTHROPIC_API_KEY: fakeKey('anth'),
      GEMINI_API_KEY: fakeKey('gem'),
      PARTICLE_API_KEY: fakeKey('part'),
    };

    const okFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/messages')) {
        return Response.json({ id: 'msg_1', content: [{ type: 'text', text: 'ok' }] }, { status: 200 });
      }
      return Response.json({ id: 'cmpl_1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }, { status: 200 });
    }) as unknown as typeof fetch;

    const ok = await probeStage0ProviderKeys(
      ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'],
      { env, fetchImpl: okFetch },
    );
    expect(ok).toHaveLength(3);
    expect(ok.every(o => o.ok)).toBe(true);

    // Missing key
    await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env: {}, fetchImpl: okFetch }))
      .rejects.toThrow(/GEMINI_API_KEY is unset/);

    // Fail closed on 401, 402, 403, 429 and never echo key
    for (const status of [401, 402, 403, 429]) {
      const errFetch = (async () => new Response('denied', { status })) as unknown as typeof fetch;
      try {
        await probeStage0ProviderKeys(['particle:particle-1'], { env, fetchImpl: errFetch });
        throw new Error('expected preflight abort on ' + status);
      } catch (e) {
        expect(e).toBeInstanceOf(HandoffGuardError);
        expect((e as Error).message).toContain('HTTP ' + status);
        expect((e as Error).message).not.toContain(env.PARTICLE_API_KEY);
      }
    }

    // Empty 200 fails closed
    const empty200 = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env, fetchImpl: empty200 }))
      .rejects.toThrow(/empty body/);

    // Malformed 200 without choices[0].message fails closed
    const badJson = (async () => Response.json({ id: 'cmpl_bad', choices: [] }, { status: 200 })) as unknown as typeof fetch;
    await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env, fetchImpl: badJson }))
      .rejects.toThrow(/without choices\[0\]\.message/);

    // Non-JSON 200, empty Anthropic content, network errors, and mismatched ANTHROPIC_BASE_URL fail closed
    const nonJson = (async () => new Response('<html>gateway</html>', { status: 200 })) as unknown as typeof fetch;
    await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env, fetchImpl: nonJson }))
      .rejects.toThrow(/non-JSON/);
    const emptyAnth = (async () => Response.json({ id: 'msg_empty', content: [] }, { status: 200 })) as unknown as typeof fetch;
    await expect(probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], { env, fetchImpl: emptyAnth }))
      .rejects.toThrow(/without content blocks/);
    const netFail = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    await expect(probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], { env, fetchImpl: netFail }))
      .rejects.toThrow(/preflight network failure/);
    await expect(probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], {
      env: { ...env, ANTHROPIC_BASE_URL: 'https://proxy.example.invalid' },
      fetchImpl: okFetch,
    })).rejects.toThrow(/ANTHROPIC_BASE_URL/);
  });

  test('parseCliArgs rejects conflicting modes, unknown arms, disallowed models, and NaN flags; runCli --plan succeeds', async () => {
    expect(() => parseCliArgs(['--selftest', '--plan'])).toThrow(/exactly one mode/);
    expect(() => parseCliArgs(['--plan', '--arms', 'bogus'])).toThrow(/unknown arm/);
    expect(() => parseCliArgs(['--plan', '--models', 'openai:gpt-6.2-sol'])).toThrow(HandoffGuardError);
    expect(() => parseCliArgs(['--plan', '--reader-model', 'anthropic:claude-haiku-5-5'])).toThrow(HandoffGuardError);
    expect(() => parseCliArgs(['--plan', '--concurrency', 'not-a-number'])).toThrow(/finite number/);
    expect(() => parseCliArgs(['--plan', '--budget-usd', 'abc'])).toThrow(/finite number/);
    const code = await runCli(['--plan', '--models', 'anthropic:claude-opus-5-5,gemini:gemini-4-neon', '--tasks', 'seq-01']);
    expect(code).toBe(0);
  });

  test('withBudgetGuard wires real SQLite BudgetRun + installPaidRequestGuard and stops over-budget requests fail-closed', async () => {
    const ledgerPath = join(tmpRoot, 'guard-test.sqlite');
    let sent = 0;
    const stubFetch = (async () => {
      sent++;
      return Response.json({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      }, { status: 200 });
    }) as unknown as typeof fetch;

    const okRun = await withBudgetGuard(
      { ledgerPath, windowCapUsd: 5, budgetUsd: 1, runnerName: 'test-ok', fetchImpl: stubFetch },
      async () => {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': fakeKey('guard') },
          body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
        });
        expect(res.status).toBe(200);
        return 'done';
      },
    );
    expect(okRun.result).toBe('done');
    expect(sent).toBe(1);
    expect(okRun.spentUsd).toBeGreaterThan(0);

    // Tiny budget that cannot cover an Opus 5.5 max_tokens reservation refuses before fetch
    let overSent = 0;
    const overFetch = (async () => {
      overSent++;
      return Response.json({}, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(withBudgetGuard(
      { ledgerPath, windowCapUsd: 5, budgetUsd: 0.0001, runnerName: 'test-over', fetchImpl: overFetch },
      async () => {
        await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': fakeKey('guard2') },
          body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 8192, messages: [{ role: 'user', content: 'hi' }] }),
        });
      },
    )).rejects.toThrow(BudgetExceededError);
    expect(overSent).toBe(0);

    // Existing ledger with recorded program cap exceeding windowCapUsd must fail closed
    const higherCapLedger = join(tmpRoot, 'higher-cap.sqlite');
    initLedger({ ledgerPath: higherCapLedger, programCapUsd: 100 });
    await expect(withBudgetGuard(
      { ledgerPath: higherCapLedger, windowCapUsd: 10, budgetUsd: 5, runnerName: 'test-cap-mismatch', fetchImpl: stubFetch },
      async () => 'should-not-run',
    )).rejects.toThrow(BudgetExceededError);
  });

  test('mapWithBoundedConcurrency respects concurrency bound and isolates rejections via Promise.allSettled', async () => {
    let active = 0;
    let peak = 0;
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const settled = await mapWithBoundedConcurrency(items, 3, async n => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 10));
      active--;
      if (n === 4) throw new Error('boom-4');
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(settled[3]!.status).toBe('rejected');
    expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(7);

    // Verify createConcurrencySemaphore transfers slots atomically across microtask wakeups
    const sem = createConcurrencySemaphore(1);
    let semActive = 0;
    let semPeak = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>(r => { releaseFirst = r; });
    const runOne = () => sem(async () => {
      semActive++;
      semPeak = Math.max(semPeak, semActive);
      await new Promise(r => setTimeout(r, 10));
      semActive--;
    });
    const t1 = sem(async () => {
      semActive++;
      semPeak = Math.max(semPeak, semActive);
      await gate;
      semActive--;
    });
    const t2 = runOne();
    releaseFirst();
    const t3 = Promise.resolve().then(() => {}).then(() => {}).then(() => runOne());
    await Promise.all([t1, t2, t3]);
    expect(semPeak).toBe(1);
  });
});

describe('real gbrain v0.60.829.0 PGLite bus, keyless selftest, and mocked Stage-0 CLI wiring', () => {
  test('real gbrain PGLite enforces optimistic concurrency (revision_required and revision_conflict)', async () => {
    const bus = await sharedPool.openTaskBus('occ-probe', [
      {
        slug: 'handoff/occ-probe/shared',
        title: 'OCC Seed',
        content: '---\ntype: note\ntitle: OCC Seed\n---\n\nInitial seed.\n',
      },
    ]);
    try {
      const read1 = await bus.callRaw('probe', 'get_page', { slug: 'handoff/occ-probe/shared', include_content: true });
      const rev1 = JSON.parse(read1.content[0]!.text!).revision as string;
      expect(rev1.length).toBeGreaterThan(0);

      // Missing expected_revision on existing page -> revision_required
      const noRev = await bus.callRaw('probe', 'put_page', {
        slug: 'handoff/occ-probe/shared',
        content: '---\ntype: note\ntitle: OCC Seed\n---\n\nNo rev.\n',
      });
      expect(noRev.isError).toBe(true);
      expect(noRev.content[0]!.text).toContain('revision_required');

      // Valid write rev1 -> rev2
      const okWrite = await bus.callRaw('writer-b', 'put_page', {
        slug: 'handoff/occ-probe/shared',
        expected_revision: rev1,
        content: '---\ntype: note\ntitle: OCC Seed\n---\n\nWriter B override.\n',
      });
      expect(okWrite.isError).toBeFalsy();

      // Stale rev1 write -> revision_conflict
      const staleWrite = await bus.callRaw('writer-a', 'put_page', {
        slug: 'handoff/occ-probe/shared',
        expected_revision: rev1,
        content: '---\ntype: note\ntitle: OCC Seed\n---\n\nWriter A stale.\n',
      });
      expect(staleWrite.isError).toBe(true);
      expect(staleWrite.content[0]!.text).toContain('revision_conflict');
      expect(bus.stats().revisionConflicts).toBeGreaterThanOrEqual(2);
    } finally {
      await bus.close();
    }
  }, 30_000);

  test('full 15-task keyless --selftest passes baseline and catches all 4 planted-bug mutants on real gbrain', async () => {
    const report = await runKeylessSelftest(HANDOFF_TASKS, { pool: sharedPool });
    expect(report.ok).toBe(true);
    expect(report.tasksCount).toBe(15);
    expect(report.sequentialCount).toBe(10);
    expect(report.parallelCount).toBe(5);

    expect(report.armSummaries.cold_no_memory.tasksPassed).toBe(0);
    expect(report.armSummaries.gbrain_bus.tasksPassed).toBe(15);
    expect(report.armSummaries.gbrain_bus.conflictPreservationRate).toBe(1);
    expect(report.armSummaries.gbrain_bus.nonClobberRate).toBe(1);
    expect(report.armSummaries.gbrain_bus.gbrainToolActivationRate).toBe(1);
    expect(report.armSummaries.raw_transcript_handoff.tasksPassed).toBe(15);
    expect(report.handoffTokenReductionRatio).toBeGreaterThan(0.5);
    expect(report.stage0Gates.readyForPaidOrPrereg).toBe(true);

    expect(report.mutants).toHaveLength(4);
    for (const m of report.mutants) {
      expect(m.caught).toBe(true);
    }
  }, 60_000);

  test('runStage0Paid wires cross-model Opus writer -> Neon reader through preflight, BudgetRun, and real gbrain (keyless mock fetch)', async () => {
    const ledgerPath = join(tmpRoot, 'stage0-mock.sqlite');
    const outDir = join(tmpRoot, 'stage0-out');
    const env = {
      ANTHROPIC_API_KEY: fakeKey('anth-s0'),
      GEMINI_API_KEY: fakeKey('gem-s0'),
    };
    const savedAnth = process.env.ANTHROPIC_API_KEY;
    const savedGem = process.env.GEMINI_API_KEY;
    process.env.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
    process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;

    let anthCalls = 0;
    let gemCalls = 0;
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      // Preflight probes (no tools array) run inside withBudgetGuard and return usage
      if (!body.tools) {
        if (url.includes('/v1/messages')) {
          return Response.json({ id: 'pf_anth', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 12, output_tokens: 2 } }, { status: 200 });
        }
        return Response.json({ id: 'pf_gem', model: 'gemini-4-neon', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 12, completion_tokens: 2 } }, { status: 200 });
      }

      if (url.includes('/v1/messages')) {
        anthCalls++;
        // Writer (Opus 5.5): turn 1 puts page, turn 2 submits
        const msgs = body.messages as Array<{ role: string }>;
        if (msgs.length === 1) {
          return Response.json({
            id: 'anth_' + anthCalls,
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-5-5',
            stop_reason: 'tool_use',
            content: [{
              type: 'tool_use',
              id: 'tu_1',
              name: 'put_page',
              input: {
                slug: 'handoff/seq-01/ingress-cutover',
                content: '---\ntype: note\ntitle: Ingress\n---\n\nport=9443 tls=tls-1.3-only path=/readyz/v2 canary=15\n',
              },
            }],
            usage: { input_tokens: 200, output_tokens: 60 },
          }, { status: 200 });
        }
        return Response.json({
          id: 'anth_' + anthCalls,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_2', name: 'submit_answer', input: { answer: 'saved' } }],
          usage: { input_tokens: 250, output_tokens: 20 },
        }, { status: 200 });
      }

      // Reader (Gemini 4 Neon): turn 1 calls get_page, turn 2 submits structured answer
      gemCalls++;
      const msgs = body.messages as Array<{ role: string }>;
      const hasToolMsg = msgs.some(m => m.role === 'tool');
      if (!hasToolMsg) {
        return Response.json({
          id: 'gem_' + gemCalls,
          model: 'gemini-4-neon',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'gc_1',
                type: 'function',
                function: { name: 'get_page', arguments: JSON.stringify({ slug: 'handoff/seq-01/ingress-cutover' }) },
              }],
            },
          }],
          usage: { prompt_tokens: 180, completion_tokens: 40 },
        }, { status: 200 });
      }
      return Response.json({
        id: 'gem_' + gemCalls,
        model: 'gemini-4-neon',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'gc_2',
              type: 'function',
              function: {
                name: 'submit_answer',
                arguments: JSON.stringify({
                  decisions: {
                    ingress_port: 9443,
                    tls_policy: 'tls-1.3-only',
                    healthcheck_path: '/readyz/v2',
                    canary_split_pct: 15,
                  },
                  conflict_detected: false,
                  rationale: 'Read from gbrain.',
                }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 320, completion_tokens: 70 },
      }, { status: 200 });
    }) as unknown as typeof fetch;

    const parsed = parseCliArgs([
      '--stage0',
      '--paid',
      '--paid-window', 'stage0-handoff-mock',
      '--paid-window-token', 'tok-mock-01',
      '--window-cap-usd', '10',
      '--budget-usd', '5',
      '--models', 'anthropic:claude-opus-5-5',
      '--reader-model', 'gemini:gemini-4-neon',
      '--arms', 'gbrain_bus',
      '--tasks', 'seq-01',
      '--concurrency', '2',
      '--ledger', ledgerPath,
      '--out', outDir,
    ]);

    try {
      const res = await runStage0Paid(parsed, { env, fetchImpl: mockFetch, pool: sharedPool });
      expect(res.scores).toHaveLength(1);
      expect(res.scores[0]!.passed).toBe(true);
      expect(res.scores[0]!.gbrainActivated).toBe(true);
      expect(res.scores[0]!.stageModels).toContain('stage-1:anthropic:claude-opus-5-5');
      expect(res.scores[0]!.stageModels).toContain('final-cold:gemini:gemini-4-neon');
      expect(res.ledgerSpentUsd).toBeGreaterThan(0);
      expect(anthCalls).toBe(2);
      expect(gemCalls).toBe(2);
    } finally {
      if (savedAnth === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedAnth;
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }
  }, 20_000);

  test('runStage0Paid bounds peak concurrent provider calls <= MAX_NEON_PARTICLE_CONCURRENCY across parallel_conflict tasks and propagates writer errors', async () => {
    const ledgerPath = join(tmpRoot, 'stage0-par-conc.sqlite');
    const env = { GEMINI_API_KEY: fakeKey('gem-par') };
    const savedGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;
    let inflight = 0;
    let peak = 0;
    const trackingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      inflight++;
      peak = Math.max(peak, inflight);
      try {
        await new Promise(r => setTimeout(r, 15));
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        if (!body.tools) {
          return Response.json({ id: 'pf', model: 'gemini-4-neon', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
        }
        return Response.json({
          id: 'gem_par',
          model: 'gemini-4-neon',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_1',
                type: 'function',
                function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'ok', decisions: {}, conflict_detected: false, rationale: 'mock' }) },
              }],
            },
          }],
          usage: { prompt_tokens: 40, completion_tokens: 15 },
        });
      } finally {
        inflight--;
      }
    }) as unknown as typeof fetch;

    try {
      const parsed = parseCliArgs([
        '--stage0', '--paid',
        '--paid-window', 'stage0-par-conc',
        '--paid-window-token', 'tok-par-01',
        '--window-cap-usd', '15',
        '--budget-usd', '10',
        '--models', 'gemini:gemini-4-neon',
        '--arms', 'gbrain_bus,cold_no_memory,raw_transcript_handoff',
        '--tasks', 'par-01,par-02,par-03,par-04',
        '--concurrency', '4',
        '--ledger', ledgerPath,
      ]);
      const res = await runStage0Paid(parsed, { env, fetchImpl: trackingFetch, pool: sharedPool });
      expect(res.scores).toHaveLength(12);
      expect(peak).toBeLessThanOrEqual(MAX_NEON_PARTICLE_CONCURRENCY);

      // Verify writer-stage error propagation in runTaskArmLive
      const errFetch = (async () => new Response('rate limited', { status: 400 })) as unknown as typeof fetch;
      const errRes = await runTaskArmLive(selectTasks(['seq-01'])[0]!, 'raw_transcript_handoff', {
        writerModel: 'gemini:gemini-4-neon',
        readerModel: 'gemini:gemini-4-neon',
        pool: sharedPool,
        fetchImpl: errFetch,
      });
      expect(errRes.score.error).toBeTruthy();
      expect(errRes.score.passed).toBe(false);
    } finally {
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }
  }, 30_000);
});

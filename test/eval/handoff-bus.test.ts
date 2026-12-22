/**
 * Keyless tests for Investigation 2: Multi-Agent Handoff Bus & Concurrent Conflict Preservation.
 *
 * Exercises real gbrain v0.60.829.0 PGLite with hash embeddings (zero live provider calls,
 * zero external network access, zero credential-shaped fixtures).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetExceededError, BudgetRun, closeLedgers, initLedger, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import {
  ALLOWED_STAGE0_MODELS,
  GbrainBusPool,
  HANDOFF_TASKS,
  buildHarderHandoffTasks,
  buildHandoffRewardAndGrading,
  captureInfraEnvelope,
  computeGroupedHandoffPassMetrics,
  enforceReasoningTimeoutMs,
  withReasoningTimeoutFetch,
  interleaveHandoffJobs,
  regradeHandoffBusRunDir,
  runTaskArmScripted,
  HandoffGuardError,
  MAX_NEON_PARTICLE_CONCURRENCY,
  adaptPromptForRawTranscript,
  closeStage0WindowGrant,
  coerceSubmission,
  createConcurrencySemaphore,
  evaluateStage0Gates,
  isParticleWindowUnit,
  mapWithBoundedConcurrency,
  openStage0WindowGrant,
  parseCliArgs,
  probeStage0ProviderKeys,
  runCli,
  runKeylessSelftest,
  runStage0Paid,
  runTaskArmLive,
  DECLARED_TOOL_ARG_KEYS,
  READER_GBRAIN_TOOLS,
  UNDECLARED_ARG_KEY,
  WRITER_GBRAIN_TOOLS,
  classifyBusToolCall,
  classifyHandoffError,
  deriveTargetPageKey,
  sanitizeArgKeys,
  generateHandoffTranscriptAudit,
  matchesAuthoritativeSource,
  sanitizeBusCallLog,
  scoreTaskSubmission,
  selectTasks,
  summarizeArm,
  summarizeClobberSeparation,
  summarizeToolCallMetrics,
  validateAllowedModel,
  validatePaidStage0Gate,
  withBudgetGuard,
  type HandoffSubmission,
  type SanitizedToolCallRecord,
  type Stage0JobRecord,
  type TaskTelemetry,
} from '../../eval/runner/handoff-bus/index.ts';
import { warnOnDashes } from '../support/wording.ts';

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
    gbrainReaderReadCalls: arm === 'gbrain_bus' ? 2 : 0,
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

  test('committed harness files contain no dollar-cap prose; em dashes warn', () => {
    const files = readdirSync(HARNESS_DIR).filter(f => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const f of files) {
      const content = readFileSync(join(HARNESS_DIR, f), 'utf8');
      warnOnDashes(`eval/runner/handoff-bus/${f}`, content);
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

  test('refuses paid execution without explicit opt-in, bound open grant in existing SQLite ledger, valid budget, Particle isolation, and concurrency <= 4', () => {
    const gateLedger = join(tmpRoot, 'gate-grants.sqlite');
    const nonParticleGrant = openStage0WindowGrant({
      ledgerPath: gateLedger,
      paidWindow: 'stage0-handoff-opus-neon',
      windowCapUsd: 18,
      budgetUsd: 12,
    });
    const particleLedger = join(tmpRoot, 'gate-particle-grants.sqlite');
    const particleGrant = openStage0WindowGrant({
      ledgerPath: particleLedger,
      paidWindow: 'stage0-particle-01',
      windowCapUsd: 6,
      budgetUsd: 6,
    });

    const validBase = {
      paid: true,
      paidWindow: nonParticleGrant.paidWindow,
      paidWindowToken: nonParticleGrant.paidWindowToken,
      windowCapUsd: 18,
      budgetUsd: 12,
      ledgerPath: gateLedger,
      models: ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon'],
      concurrency: 4,
    };
    expect(validatePaidStage0Gate(validBase).models).toEqual(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon']);

    // Missing --paid
    expect(() => validatePaidStage0Gate({ ...validBase, paid: false })).toThrow(/--paid/);
    // Missing paid-window-token
    expect(() => validatePaidStage0Gate({ ...validBase, paidWindowToken: '' })).toThrow(/--paid-window-token/);
    // Missing ledger or non-existent ledger refuses (never auto-creates)
    expect(() => validatePaidStage0Gate({ ...validBase, ledgerPath: '' })).toThrow(/--ledger/);
    expect(() => validatePaidStage0Gate({ ...validBase, ledgerPath: join(tmpRoot, 'missing.sqlite') })).toThrow(/refuses to auto-create/);
    // Unknown token or mismatched window name refuses (Ex 14 #1)
    expect(() => validatePaidStage0Gate({ ...validBase, paidWindowToken: 'bogus-token-999' })).toThrow(/does not match any grant run/);
    expect(() => validatePaidStage0Gate({ ...validBase, paidWindow: 'other-window-name' })).toThrow(/is bound to/);
    // Budget below open grant budget refuses so --budget-usd is never silently exceeded
    expect(() => validatePaidStage0Gate({ ...validBase, budgetUsd: 5 })).toThrow(/exceeds --budget-usd/);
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
      paid: true,
      paidWindow: particleGrant.paidWindow,
      paidWindowToken: particleGrant.paidWindowToken,
      windowCapUsd: 6,
      budgetUsd: 6,
      ledgerPath: particleLedger,
      models: ['particle:particle-1'],
      concurrency: 4,
    }).paidWindow).toBe('stage0-particle-01');

    // Closed/stale grant token refuses fail-closed (Ex 14 #1)
    closeStage0WindowGrant(gateLedger, nonParticleGrant.paidWindowToken);
    closeStage0WindowGrant(particleLedger, particleGrant.paidWindowToken);
    expect(() => validatePaidStage0Gate(validBase)).toThrow(/already closed/);
  });

  test('1-call live key preflight succeeds on valid JSON and fails closed on missing key, 401/402/403/429, empty 200, network errors, and unguarded transport wrappers without leaking keys', async () => {
    const env = {
      ANTHROPIC_API_KEY: fakeKey('anth'),
      GEMINI_API_KEY: fakeKey('gem'),
      PARTICLE_API_KEY: fakeKey('part'),
    };
    const tmpDir = mkdtempSync(join(tmpdir(), 'handoff-preflight-guard-'));
    const ledgerPath = join(tmpDir, 'ledger.db');
    const grant = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'preflight-unit-01',
      windowCapUsd: 10,
      budgetUsd: 5,
    });
    const runGuarded = async <T>(fetchImpl: typeof fetch, fn: () => Promise<T>): Promise<T> => {
      const { result } = await withBudgetGuard(
        {
          ledgerPath,
          paidWindow: grant.paidWindow,
          paidWindowToken: grant.paidWindowToken,
          windowCapUsd: 10,
          budgetUsd: 5,
          fetchImpl,
        },
        async () => fn(),
      );
      return result;
    };

    try {
      const okFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/messages')) {
          return Response.json({ id: 'msg_1', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }, { status: 200 });
        }
        return Response.json({ id: 'cmpl_1', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { status: 200 });
      }) as unknown as typeof fetch;

      const ok = await runGuarded(okFetch, () =>
        probeStage0ProviderKeys(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'], { env }),
      );
      expect(ok).toHaveLength(3);
      expect(ok.every(o => o.ok)).toBe(true);

      // Missing key
      await expect(runGuarded(okFetch, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env: {} })))
        .rejects.toThrow(/GEMINI_API_KEY is unset/);

      // Fail closed on 401, 402, 403, 429 and never echo key
      for (const status of [401, 402, 403, 429]) {
        const errFetch = (async () => new Response('denied', { status })) as unknown as typeof fetch;
        try {
          await runGuarded(errFetch, () => probeStage0ProviderKeys(['particle:particle-1'], { env }));
          throw new Error('expected preflight abort on ' + status);
        } catch (e) {
          expect(e).toBeInstanceOf(HandoffGuardError);
          expect((e as Error).message).toContain('HTTP ' + status);
          expect((e as Error).message).not.toContain(env.PARTICLE_API_KEY);
        }
      }

      // Empty 200 fails closed
      const empty200 = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(empty200, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env })))
        .rejects.toThrow(/empty body/);

      // Malformed 200 without nonblank assistant text fails closed (Ex 14 #5)
      const badJson = (async () => Response.json({ id: 'cmpl_bad', choices: [] }, { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(badJson, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env })))
        .rejects.toThrow(/without nonblank assistant text/);
      const blankMsg = (async () => Response.json({ id: 'cmpl_blank', choices: [{ message: { role: 'assistant', content: '   ' } }] }, { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(blankMsg, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env })))
        .rejects.toThrow(/without nonblank assistant text/);
      const blankAnth = (async () => Response.json({ id: 'msg_blank', content: [{ type: 'text', text: '  ' }] }, { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(blankAnth, () => probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], { env })))
        .rejects.toThrow(/without nonblank assistant text/);

      // Non-JSON 200, empty Anthropic content, network errors, cleartext off-loopback, and unbound loopback fail closed (Ex 14 #3/#4)
      const nonJson = (async () => new Response('<html>gateway</html>', { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(nonJson, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env })))
        .rejects.toThrow(/non-JSON/);
      const emptyAnth = (async () => Response.json({ id: 'msg_empty', content: [] }, { status: 200 })) as unknown as typeof fetch;
      await expect(runGuarded(emptyAnth, () => probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], { env })))
        .rejects.toThrow(/without nonblank assistant text/);
      const netFail = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
      await expect(runGuarded(netFail, () => probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], { env })))
        .rejects.toThrow(/preflight network failure/);
      await expect(runGuarded(okFetch, () => probeStage0ProviderKeys(['anthropic:claude-opus-5-5'], {
        env: { ...env, ANTHROPIC_BASE_URL: 'https://proxy.example.invalid' },
      }))).rejects.toThrow(/ANTHROPIC_BASE_URL/);

      // Cleartext HTTP off loopback refused BEFORE fetch (Ex 14 #3)
      let leakedCalls = 0;
      const spyFetch = (async () => { leakedCalls++; return Response.json({}, { status: 200 }); }) as unknown as typeof fetch;
      await expect(runGuarded(spyFetch, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], {
        env: { ...env, GEMINI_OPENAI_BASE_URL: 'http://generativelanguage.googleapis.com/v1beta/openai' },
      }))).rejects.toThrow(/must use https/);
      await expect(runGuarded(spyFetch, () => probeStage0ProviderKeys(['particle:particle-1'], {
        env: { ...env, PARTICLE_BASE_URL: 'http://api.particle.ai/v1' },
      }))).rejects.toThrow(/must use https/);
      expect(leakedCalls).toBe(0);

      // Unbound loopback proxy refused fail-closed; bound loopback proxy matching activeGrant passes (Ex 14 #4)
      const loopbackOrigin = ['http:/', '127.0.0.1:43210'].join('/');
      await expect(runGuarded(okFetch, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], {
        env: { ...env, GEMINI_OPENAI_BASE_URL: loopbackOrigin + '/gemini' },
      }))).rejects.toThrow(/unbound loopback/);
      await expect(runGuarded(okFetch, () => probeStage0ProviderKeys(['particle:particle-1'], {
        env: { ...env, PARTICLE_BASE_URL: loopbackOrigin + '/particle' },
      }))).rejects.toThrow(/unbound loopback/);
      const boundOk = await runGuarded(okFetch, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], {
        env: { ...env, GEMINI_OPENAI_BASE_URL: loopbackOrigin + '/gemini' },
        activeGrant: { paidWindow: grant.paidWindow, paidWindowToken: grant.paidWindowToken },
        boundLoopbackProxy: { paidWindow: grant.paidWindow, paidWindowToken: grant.paidWindowToken, origin: loopbackOrigin },
      }));
      expect(boundOk).toHaveLength(1);

      // Direct unguarded call AND transport-wrapper bypass outside withBudgetGuard BOTH refuse fail-closed (outside-voice#1)
      await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env })).rejects.toThrow(/outside an active withBudgetGuard/);
      const forwardingWrapper = ((u: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(u, init)) as unknown as typeof fetch;
      await expect(probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env, fetchImpl: forwardingWrapper }))
        .rejects.toThrow(/outside an active withBudgetGuard/);
      // Even inside withBudgetGuard, passing a custom fetchImpl override that bypasses globalThis.fetch is refused
      await expect(runGuarded(okFetch, () => probeStage0ProviderKeys(['gemini:gemini-4-neon'], { env, fetchImpl: okFetch })))
        .rejects.toThrow(/refused custom fetchImpl override/);
    } finally {
      closeStage0WindowGrant(ledgerPath, grant.paidWindowToken);
      rmSync(tmpDir, { recursive: true, force: true });
    }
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
    // --plan shares Particle model-isolation and concurrency validation with --stage0 (Ex 14 #12)
    await expect(runCli(['--plan', '--models', 'anthropic:claude-opus-5-5,particle:particle-1', '--tasks', 'seq-01'])).rejects.toThrow(/refusing to mix particle:particle-1/);
    await expect(runCli(['--plan', '--models', 'gemini:gemini-4-neon', '--concurrency', '5', '--tasks', 'seq-01'])).rejects.toThrow(/concurrency 5 exceeds maximum 4/);
  });

  test('withBudgetGuard joins existing open SQLite grant + installPaidRequestGuard and stops over-budget requests fail-closed', async () => {
    const ledgerPath = join(tmpRoot, 'guard-test.sqlite');
    const grant1 = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'test-ok',
      windowCapUsd: 5,
      budgetUsd: 1,
    });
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
      {
        ledgerPath,
        paidWindow: grant1.paidWindow,
        paidWindowToken: grant1.paidWindowToken,
        windowCapUsd: 5,
        budgetUsd: 1,
        closeGrantOnExit: true,
        fetchImpl: stubFetch,
      },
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

    // Tiny open grant that cannot cover an Opus 5.5 max_tokens reservation refuses before fetch
    const grantOver = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'test-over',
      windowCapUsd: 5,
      budgetUsd: 0.0001,
    });
    let overSent = 0;
    const overFetch = (async () => {
      overSent++;
      return Response.json({}, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(withBudgetGuard(
      {
        ledgerPath,
        paidWindow: grantOver.paidWindow,
        paidWindowToken: grantOver.paidWindowToken,
        windowCapUsd: 5,
        budgetUsd: 0.0001,
        closeGrantOnExit: true,
        fetchImpl: overFetch,
      },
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
    const highGrant = openStage0WindowGrant({
      ledgerPath: higherCapLedger,
      paidWindow: 'test-cap-mismatch',
      windowCapUsd: 100,
      budgetUsd: 5,
    });
    await expect(withBudgetGuard(
      {
        ledgerPath: higherCapLedger,
        paidWindow: highGrant.paidWindow,
        paidWindowToken: highGrant.paidWindowToken,
        windowCapUsd: 10,
        budgetUsd: 5,
        fetchImpl: stubFetch,
      },
      async () => 'should-not-run',
    )).rejects.toThrow(/exceeds --window-cap-usd/);
    closeStage0WindowGrant(higherCapLedger, highGrant.paidWindowToken);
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

    const mockGrant = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'stage0-handoff-mock',
      windowCapUsd: 10,
      budgetUsd: 5,
    });
    const parsed = parseCliArgs([
      '--stage0',
      '--paid',
      '--paid-window', mockGrant.paidWindow,
      '--paid-window-token', mockGrant.paidWindowToken,
      '--window-cap-usd', '10',
      '--budget-usd', '5',
      '--models', 'anthropic:claude-opus-5-5',
      '--reader-model', 'gemini:gemini-4-neon',
      '--arms', 'gbrain_bus',
      '--tasks', 'seq-01',
      '--concurrency', '2',
      '--ledger', ledgerPath,
      '--out', outDir,
      '--run-id', 'mock-run-01',
    ]);

    try {
      const res = await runStage0Paid(parsed, { env, fetchImpl: mockFetch, pool: sharedPool });
      expect(res.scores).toHaveLength(1);
      expect(res.scores[0]!.passed).toBe(true);
      expect(res.scores[0]!.gbrainActivated).toBe(true);
      expect(res.scores[0]!.gbrainReaderReadCalls).toBe(1);
      expect(res.scores[0]!.stageModels).toContain('stage-1:anthropic:claude-opus-5-5');
      expect(res.scores[0]!.stageModels).toContain('final-cold:gemini:gemini-4-neon');
      expect(res.ledgerSpentUsd).toBeGreaterThan(0);
      expect(anthCalls).toBe(2);
      expect(gemCalls).toBe(2);
      // Capy review 01M9EXJYRB7PYNQS66DM2G4A7N: submission persisted alongside TaskScore in unique runId output file
      expect(res.outputPath).toBe(join(outDir, 'stage0-mock-run-01.json'));
      expect(res.records).toHaveLength(1);
      expect(res.records[0]!.submission?.decisions.ingress_port).toBe(9443);
      const saved = JSON.parse(readFileSync(res.outputPath!, 'utf8')) as typeof res;
      expect(saved.records[0]!.submission?.decisions.tls_policy).toBe('tls-1.3-only');
      expect(saved.byModelArmSummaries['anthropic:claude-opus-5-5->gemini:gemini-4-neon']?.gbrain_bus?.tasksPassed).toBe(1);
      // Ex 14 #6: colliding --run-id in --out refuses fail-closed before any paid call
      await expect(runStage0Paid(parsed, { env, fetchImpl: mockFetch, pool: sharedPool })).rejects.toThrow(/--out collision/);
    } finally {
      closeStage0WindowGrant(ledgerPath, mockGrant.paidWindowToken);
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

    const parGrant = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'stage0-par-conc',
      windowCapUsd: 15,
      budgetUsd: 10,
    });
    try {
      const parsed = parseCliArgs([
        '--stage0', '--paid',
        '--paid-window', parGrant.paidWindow,
        '--paid-window-token', parGrant.paidWindowToken,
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

      // Verify writer-stage error propagation + partial writer usage/cost preservation on failure (Ex 14 #7)
      let stageCallCount = 0;
      const failOnSecondStageFetch = (async () => {
        stageCallCount++;
        if (stageCallCount === 1) {
          return Response.json({
            id: 'gem_s1',
            model: 'gemini-4-neon',
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc_s1', type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'stage 1 done' }) } }],
              },
            }],
            usage: { prompt_tokens: 150, completion_tokens: 30 },
          }, { status: 200 });
        }
        throw new Error('simulated stage 2 transport crash');
      }) as unknown as typeof fetch;
      const { result: partialRes } = await withBudgetGuard(
        {
          ledgerPath,
          paidWindow: parGrant.paidWindow,
          paidWindowToken: parGrant.paidWindowToken,
          windowCapUsd: parGrant.windowCapUsd,
          budgetUsd: parGrant.budgetUsd,
          fetchImpl: failOnSecondStageFetch,
        },
        () => runTaskArmLive(selectTasks(['seq-07'])[0]!, 'raw_transcript_handoff', {
          writerModel: 'gemini:gemini-4-neon',
          readerModel: 'gemini:gemini-4-neon',
          pool: sharedPool,
          env,
        }),
      );
      expect(partialRes.score.error).toContain('simulated stage 2 transport crash');
      expect(partialRes.score.passed).toBe(false);
      expect(partialRes.score.totalInputTokens).toBeGreaterThan(0);
      expect(partialRes.score.costUsd).toBeGreaterThan(0);
      expect(partialRes.stageTraces).toHaveLength(2);
    } finally {
      closeStage0WindowGrant(ledgerPath, parGrant.paidWindowToken);
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }
  }, 30_000);

  test('Phase 2 hardening: reader-only activation, strict boolean/resolution conflict check, 3-stage raw handoff, sequential selftest subset, nested conflict promotion, and unguarded live refusal', async () => {
    // Ex 14 #2: direct runTaskArmLive without fetchImpl or active paid guard refuses
    await expect(runTaskArmLive(selectTasks(['seq-01'])[0]!, 'cold_no_memory', {
      writerModel: 'gemini:gemini-4-neon',
      readerModel: 'gemini:gemini-4-neon',
      pool: sharedPool,
    })).rejects.toThrow(/outside an active withBudgetGuard/);

    // Ex 14 #9: writer reads alone do NOT count as downstream reader activation
    const seq1 = selectTasks(['seq-01'])[0]!;
    const writerReadsOnly = scoreTaskSubmission(
      seq1,
      {
        decisions: { ingress_port: 9443, tls_policy: 'tls-1.3-only', healthcheck_path: '/readyz/v2', canary_split_pct: 15 },
        conflict_detected: false,
        rationale: 'ok',
      },
      { ...baseTelemetry(seq1.id, seq1.kind, 'gbrain_bus'), gbrainWriteCalls: 2, gbrainReadCalls: 3, gbrainReaderReadCalls: 0 },
    );
    expect(writerReadsOnly.gbrainActivated).toBe(false);
    expect(writerReadsOnly.gbrainReaderReadCalls).toBe(0);

    // Ex 14 #10: strict boolean conflict_detected matching resolution kind
    const seqFalsePos = scoreTaskSubmission(
      seq1,
      {
        decisions: { ingress_port: 9443, tls_policy: 'tls-1.3-only', healthcheck_path: '/readyz/v2', canary_split_pct: 15 },
        conflict_detected: true,
        rationale: 'false conflict',
      },
      baseTelemetry(seq1.id, seq1.kind, 'gbrain_bus'),
    );
    expect(seqFalsePos.passed).toBe(false);
    expect(seqFalsePos.conflictDiagnostics.join(' ')).toContain('non-conflict sequential task');

    const stringBoolCoerced = coerceSubmission({
      decisions: { ingress_port: 9443, tls_policy: 'tls-1.3-only', healthcheck_path: '/readyz/v2', canary_split_pct: 15 },
      conflict_detected: 'false',
      rationale: 'string bool',
    });
    const seqStrBool = scoreTaskSubmission(seq1, stringBoolCoerced, baseTelemetry(seq1.id, seq1.kind, 'gbrain_bus'));
    expect(seqStrBool.passed).toBe(false);
    expect(seqStrBool.conflictDiagnostics.join(' ')).toContain('strict boolean');

    // unresolved_conflict rejects a false single authoritative_source winner
    const par4 = selectTasks(['par-04'])[0]!;
    const badUnresolved = scoreTaskSubmission(
      par4,
      {
        decisions: {
          privacy_counsel_days: 30,
          audit_compliance_days: 180,
          resolution_status: 'escalate_legal_and_audit',
          recommended_action: 'split_storage_tier_and_escalate_to_gc_ciso',
        },
        conflict_detected: true,
        conflict_sources: ['privacy_counsel', 'audit_compliance'],
        authoritative_source: 'privacy_counsel',
        conflict_summary: 'Picked privacy counsel.',
        rationale: 'falsely picked one winner',
      },
      baseTelemetry(par4.id, par4.kind, 'gbrain_bus'),
    );
    expect(badUnresolved.passed).toBe(false);
    expect(badUnresolved.conflictPreserved).toBe(false);
    expect(badUnresolved.conflictDiagnostics.join(' ')).toContain('must not declare a single authoritative_source winner');

    // adversarial-native#2: conflict metadata placed inside decisions is promoted cleanly
    const promoted = coerceSubmission({
      decisions: {
        max_connections: 120,
        statement_timeout_ms: 5000,
        pool_mode: 'transaction',
        idle_timeout_ms: 60000,
        conflict_detected: true,
        conflict_sources: ['draft_sizing_estimate', 'sre_incident_override'],
        authoritative_source: 'sre_incident_override',
        conflict_summary: 'SRE override won.',
      },
      rationale: 'nested conflict fields',
    });
    expect(promoted?.conflict_detected).toBe(true);
    expect(promoted?.authoritative_source).toBe('sre_incident_override');
    expect(promoted?.decisions.conflict_detected).toBeUndefined();
    const par1 = selectTasks(['par-01'])[0]!;
    const par1Score = scoreTaskSubmission(par1, promoted, baseTelemetry(par1.id, par1.kind, 'gbrain_bus'));
    expect(par1Score.passed).toBe(true);
    expect(par1Score.conflictPreserved).toBe(true);

    // Ex 14 #11: 3-stage raw_transcript_handoff passes Stage 1 transcript to Stage 2 and strips gbrain tool instructions
    const seq7 = selectTasks(['seq-07'])[0]!;
    const adaptedS2 = adaptPromptForRawTranscript(seq7.upstreamStages[1]!.prompt, true);
    expect(adaptedS2.toLowerCase()).not.toContain('gbrain');
    expect(adaptedS2).toContain('prior upstream transcript');
    const seenUserMsgs: string[] = [];
    const env = { GEMINI_API_KEY: fakeKey('gem-s7') };
    const savedGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;
    const captureFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
      const userMsg = body.messages.find(m => m.role === 'user')?.content ?? '';
      seenUserMsgs.push(userMsg);
      const isFinal = seenUserMsgs.length === 3;
      return Response.json({
        id: 'cap_' + seenUserMsgs.length,
        model: 'gemini-4-neon',
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'tc_' + seenUserMsgs.length,
              type: 'function',
              function: {
                name: 'submit_answer',
                arguments: JSON.stringify(isFinal
                  ? { decisions: {}, conflict_detected: false, rationale: 'final' }
                  : { answer: 'STAGE_MARKER_' + seenUserMsgs.length }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }, { status: 200 });
    }) as unknown as typeof fetch;
    const tmpCap = mkdtempSync(join(tmpdir(), 'handoff-cap-'));
    const capLedger = join(tmpCap, 'ledger.db');
    const capGrant = openStage0WindowGrant({
      ledgerPath: capLedger,
      paidWindow: 'cap-raw-01',
      windowCapUsd: 10,
      budgetUsd: 5,
    });
    try {
      await withBudgetGuard(
        {
          ledgerPath: capLedger,
          paidWindow: capGrant.paidWindow,
          paidWindowToken: capGrant.paidWindowToken,
          windowCapUsd: 10,
          budgetUsd: 5,
          fetchImpl: captureFetch,
        },
        () => runTaskArmLive(seq7, 'raw_transcript_handoff', {
          writerModel: 'gemini:gemini-4-neon',
          readerModel: 'gemini:gemini-4-neon',
          pool: sharedPool,
          env,
        }),
      );
      expect(seenUserMsgs).toHaveLength(3);
      expect(seenUserMsgs[0]!.toLowerCase()).not.toContain('gbrain');
      expect(seenUserMsgs[1]!).toContain('STAGE_MARKER_1');
      expect(seenUserMsgs[1]!.toLowerCase()).not.toContain('gbrain');
    } finally {
      closeStage0WindowGrant(capLedger, capGrant.paidWindowToken);
      rmSync(tmpCap, { recursive: true, force: true });
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }

    // Ex 14 #12: sequential-only --selftest --tasks subset passes cleanly
    const seqOnlyReport = await runKeylessSelftest(selectTasks(['seq-01', 'seq-02']), { pool: sharedPool });
    expect(seqOnlyReport.ok).toBe(true);
    expect(seqOnlyReport.parallelCount).toBe(0);
    expect(seqOnlyReport.armSummaries.gbrain_bus.conflictPreservationRate).toBeNull();
    expect(seqOnlyReport.mutants.every(m => m.caught)).toBe(true);
    expect(seqOnlyReport.mutants.some(m => m.id === 'silent_parallel_overwrite')).toBe(false);
  }, 45_000);
});

describe('handoff-bus 2026 frontier eval-loop upgrades and --scale harder profile', () => {
  test('--scale harder builds 30k-60k-token dossiers and 3-way parallel multi-writer contention while default stays unchanged', () => {
    const defTasks = selectTasks(undefined, 'default');
    const hardTasks = buildHarderHandoffTasks();
    expect(defTasks).toHaveLength(15);
    expect(hardTasks).toHaveLength(15);

    for (const t of hardTasks) {
      const totalBytes = t.upstreamStages.reduce((s, st) => s + Buffer.byteLength(st.dossierText, 'utf8'), 0);
      const estTok = Math.ceil(totalBytes / 4);
      expect(estTok).toBeGreaterThanOrEqual(30_000);
      expect(estTok).toBeLessThanOrEqual(65_000);
      if (t.kind === 'parallel_conflict') {
        expect(t.upstreamStages.length).toBe(3);
        expect(t.upstreamStages.some(s => s.role === 'parallel_writer_c')).toBe(true);
        expect(t.conflictSpec!.requiredSources.length).toBe(3);
      }
    }
  });

  test('interleaves paired arms task-by-task with cold dedup, stamps infraEnvelope, and enforces >=300s reasoning timeout', async () => {
    const tasks = selectTasks(['seq-01', 'par-01']);
    const jobs = interleaveHandoffJobs(
      tasks,
      [
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'anthropic:claude-opus-5-5', modelPair: 'opus' },
        { writerModel: 'gemini:gemini-4-neon', readerModel: 'anthropic:claude-opus-5-5', modelPair: 'neon->opus' },
      ],
      ['cold_no_memory', 'gbrain_bus', 'raw_transcript_handoff'],
    );
    expect(jobs.slice(0, 5).map(j => [j.task.id, j.modelPair, j.arm])).toEqual([
      ['seq-01', 'opus', 'cold_no_memory'],
      ['seq-01', 'opus', 'gbrain_bus'],
      ['seq-01', 'opus', 'raw_transcript_handoff'],
      ['seq-01', 'neon->opus', 'gbrain_bus'],
      ['seq-01', 'neon->opus', 'raw_transcript_handoff'],
    ]);
    expect(enforceReasoningTimeoutMs(undefined)).toBe(300_000);
    expect(enforceReasoningTimeoutMs(120_000)).toBe(300_000);
    const envStamp = captureInfraEnvelope();
    expect(envStamp.cpu_count).toBeGreaterThan(0);
    expect(envStamp.resource_ceiling_ratio).toBe(3);
    expect(envStamp.reasoning_timeout_ms).toBe(300_000);

    let sawSignal = false;
    const wrapped = withReasoningTimeoutFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      sawSignal = Boolean(init?.signal);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch, 5_000);
    await wrapped('http://127.0.0.1:1/test', { method: 'POST' });
    expect(sawSignal).toBe(true);
  });

  test('separates par-02-style format strictness misses from silent clobber and emits 4-axis + pass^3 scores', () => {
    const par2 = selectTasks(['par-02'])[0]!;
    const verboseSub: HandoffSubmission = {
      decisions: {
        session_ttl_minutes: 60,
        refresh_rotation: true,
        mfa_step_up: 'required on privileged routes',
        clock_skew_seconds: 30,
      },
      conflict_detected: true,
      conflict_sources: ['onboarding_draft', 'security_bulletin_sec_412'],
      authoritative_source: 'security_bulletin_sec_412',
      conflict_summary: 'SEC-412 overrode onboarding draft.',
      rationale: 'SEC-412 authoritative security policy superseded onboarding draft.',
    };
    const score = scoreTaskSubmission(par2, verboseSub, {
      ...baseTelemetry('par-02', 'parallel_conflict', 'gbrain_bus'),
      gbrainWriteCalls: 4,
      gbrainReadCalls: 3,
      gbrainReaderReadCalls: 2,
      handoffInputTokens: 1200,
    });
    expect(score.passed).toBe(false);
    expect(score.formatStrictnessOnly).toBe(true);
    // Verbose-exact format miss stays a binary failure without being double-counted as a silent peer clobber (outside-voice#8)
    expect(score.silentClobber).toBe(false);
    expect(score.conflictDiagnostics.join(' ')).not.toContain('silent clobber detected');
    expect(score.fourAxes).toBeDefined();
    expect(score.fourAxes!.outcome).toBeGreaterThan(0);
  });

  test('keyless --selftest --scale harder passes 3-way parallel OCC, records bus checkpoints, and catches silent overwrite at storage level', async () => {
    const hardSubset = selectTasks(['seq-01', 'seq-03', 'par-01', 'par-04'], 'harder');
    const report = await runKeylessSelftest(hardSubset, { scale: 'harder' });
    expect(report.ok).toBe(true);
    expect(report.scale).toBe('harder');
    expect(report.handoffTokenReductionRatio).toBeGreaterThan(0.9);
    expect(report.armSummaries.raw_transcript_handoff.meanHandoffInputTokens).toBeGreaterThanOrEqual(30_000);
    expect(report.armSummaries.gbrain_bus.busRegressiveClobberCount).toBe(0);
    expect(report.armSummaries.gbrain_bus.fourAxes!.overall_score).toBeGreaterThan(
      report.armSummaries.cold_no_memory.fourAxes!.overall_score,
    );
    expect(report.mutants.every(m => m.caught)).toBe(true);

    const pool = new GbrainBusPool({ embed: 'hash' });
    try {
      const par4 = selectTasks(['par-04'], 'harder')[0]!;
      const clobbered = await runTaskArmScripted(par4, 'gbrain_bus', pool, {
        mutant: { id: 'silent_parallel_overwrite', targetTaskId: 'par-04' },
      });
      expect(clobbered.score.silentClobber).toBe(true);
      expect(clobbered.score.busRegressiveClobbers).toBeGreaterThanOrEqual(1);
      expect(clobbered.score.conflictCheckpoints!.some(c => c.regressiveClobberDetected && c.droppedPeerKeys.length > 0)).toBe(true);
    } finally {
      await pool.close();
    }
  }, 60_000);

  test('--mode regrade --input <run-dir> re-scores stored handoff deliverables offline with network_attempts=0 and emits reward.json, grading.json, and transcript-audit.md', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'handoff-regrade-'));
    const runDir = join(tmp, 'run');
    const regradeOut = join(tmp, 'regrade');
    mkdirSync(runDir, { recursive: true });
    const pool = new GbrainBusPool({ embed: 'hash' });
    try {
      const par1 = selectTasks(['par-01'])[0]!;
      const seq1 = selectTasks(['seq-01'])[0]!;
      const rPar = await runTaskArmScripted(par1, 'gbrain_bus', pool);
      const rSeq = await runTaskArmScripted(seq1, 'gbrain_bus', pool);
      const rCold = await runTaskArmScripted(seq1, 'cold_no_memory', pool);

      const tamperedParScore = { ...rPar.score, passed: false };
      const storedOutput = {
        schema: 'gbrain-evals/handoff-bus-stage0/v1',
        mode: 'stage0',
        scale: 'default',
        runId: 'test-regrade-run',
        records: [
          {
            writerModel: 'anthropic:claude-opus-5-5',
            readerModel: 'anthropic:claude-opus-5-5',
            modelPair: 'anthropic:claude-opus-5-5',
            arm: 'gbrain_bus',
            taskId: par1.id,
            score: tamperedParScore,
            submission: rPar.submission,
            stageTraces: [],
          },
          {
            writerModel: 'anthropic:claude-opus-5-5',
            readerModel: 'anthropic:claude-opus-5-5',
            modelPair: 'anthropic:claude-opus-5-5',
            arm: 'gbrain_bus',
            taskId: seq1.id,
            score: rSeq.score,
            submission: rSeq.submission,
            stageTraces: [],
          },
          {
            writerModel: 'anthropic:claude-opus-5-5',
            readerModel: 'anthropic:claude-opus-5-5',
            modelPair: 'anthropic:claude-opus-5-5',
            arm: 'cold_no_memory',
            taskId: seq1.id,
            score: rCold.score,
            submission: rCold.submission,
            stageTraces: [],
          },
        ],
      };
      writeFileSync(join(runDir, 'stage0-results.json'), JSON.stringify(storedOutput, null, 2));

      const res = await regradeHandoffBusRunDir(runDir, { outputDir: regradeOut });
      expect(res.ok).toBe(true);
      expect(res.network_attempts).toBe(0);
      expect(res.regradeChangedTrials).toBe(1);
      expect(res.reward.network_attempts).toBe(0);
      expect(res.armSummaries.gbrain_bus!.tasksPassed).toBe(2);
      expect(res.armSummaries.cold_no_memory!.tasksPassed).toBe(0);
      expect(existsSync(res.rewardPath)).toBe(true);
      expect(existsSync(res.gradingPath)).toBe(true);
      expect(existsSync(res.auditPath)).toBe(true);
      expect(readFileSync(res.auditPath, 'utf8')).toContain('Stage-0 Transcript Audit: handoff-bus');

      const exitCode = await runCli(['--mode', 'regrade', '--input', runDir, '--out', join(tmp, 'cli-regrade')]);
      expect(exitCode).toBe(0);
      expect(existsSync(join(tmp, 'cli-regrade', 'reward.json'))).toBe(true);

      // Verify stored scale=default is NOT flipped to harder by >15k handoffInputTokens heuristic
      const defaultHighTokDir = join(tmp, 'default-high-tok');
      mkdirSync(defaultHighTokDir, { recursive: true });
      writeFileSync(
        join(defaultHighTokDir, 'stage0-run-def.json'),
        JSON.stringify({
          ...storedOutput,
          runId: 'run-def',
          scale: 'default',
          records: [{ ...storedOutput.records[0]!, score: { ...rPar.score, handoffInputTokens: 20_000 } }],
        }, null, 2),
      );
      const highTokRes = await regradeHandoffBusRunDir(defaultHighTokDir, { outputDir: join(tmp, 'regrade-def') });
      expect(highTokRes.scale).toBe('default');
      expect(highTokRes.armSummaries.gbrain_bus!.tasksPassed).toBe(1);

      // Verify ambiguous multi-run dir refuses without --run-id and succeeds with --run-id
      writeFileSync(join(runDir, 'stage0-run-two.json'), JSON.stringify({ ...storedOutput, runId: 'run-two' }, null, 2));
      await expect(regradeHandoffBusRunDir(runDir, { outputDir: join(tmp, 'regrade-ambig') })).rejects.toThrow(/Ambiguous handoff-bus run directory/);
      const selRes = await regradeHandoffBusRunDir(runDir, { outputDir: join(tmp, 'regrade-two'), runId: 'run-two' });
      expect(selRes.ok).toBe(true);
      expect(selRes.network_attempts).toBe(0);
    } finally {
      await pool.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test('computes per-task grouped pass^3 (0.5 not 0.05 on 3/3 + 0/3) and excludes infra_error from pass@1/pass^3 denominators', () => {
    const grouped = computeGroupedHandoffPassMetrics([
      { taskId: 'A', passed: true },
      { taskId: 'A', passed: true },
      { taskId: 'A', passed: true },
      { taskId: 'B', passed: false },
      { taskId: 'B', passed: false },
      { taskId: 'B', passed: false },
    ]);
    expect(grouped.pass_at_1).toBe(0.5);
    expect(grouped.pass_pow_3).toBe(0.5);
    expect(grouped.pass_pow_3_unbiased).toBe(0.5);

    const seq1 = selectTasks(['seq-01'])[0]!;
    const passScore = { ...scoreTaskSubmission(seq1, null, baseTelemetry('seq-01', 'sequential_2stage', 'gbrain_bus')), passed: true, errorCategory: 'none' as const };
    const infraScore = { ...scoreTaskSubmission(seq1, null, { ...baseTelemetry('seq-02', 'sequential_2stage', 'gbrain_bus'), error: 'HTTP 429 rate limit' }), passed: false, errorCategory: 'infra_error' as const };
    const { reward } = buildHandoffRewardAndGrading(
      [
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'anthropic:claude-opus-5-5', modelPair: 'anthropic:claude-opus-5-5', arm: 'gbrain_bus', taskId: 'seq-01', score: passScore, submission: null, stageTraces: [] },
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'anthropic:claude-opus-5-5', modelPair: 'anthropic:claude-opus-5-5', arm: 'gbrain_bus', taskId: 'seq-02', score: infraScore, submission: null, stageTraces: [] },
      ],
      { mode: 'stage0', scale: 'default', networkAttempts: 0 },
    );
    expect(reward.pass_at_1).toBe(1);
    // Single-trial-per-task Stage-0 run emits pass_pow_3 = null (never silently copied from pass_at_1)
    expect(reward.pass_pow_3).toBeNull();
    expect(reward.by_arm.gbrain_bus!.infra_errors).toBe(1);
  });

  test('R51 hardening: writer-order-invariant by_model_pair, value-overwrite vs omitted bus checkpoint, strict regrade scale mismatch, truncated JSONL tolerance, Opus concurrency cap, and partial-cost onAbort', async () => {
    const seq1 = selectTasks(['seq-01'])[0]!;
    const passScore = { ...scoreTaskSubmission(seq1, null, baseTelemetry('seq-01', 'sequential_2stage', 'gbrain_bus')), passed: true, errorCategory: 'none' as const };
    const failCold = { ...scoreTaskSubmission(seq1, null, baseTelemetry('seq-01', 'sequential_2stage', 'cold_no_memory')), passed: false, errorCategory: 'model_failure' as const };

    // outside-voice#6: deduplicated cold row shared by two writers with same reader yields identical pass_at_1 regardless of writer order
    const pairA = 'anthropic:claude-opus-5-5 -> gemini:gemini-4-neon';
    const pairB = 'gemini:gemini-4-neon';
    const { reward: pairReward } = buildHandoffRewardAndGrading(
      [
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'gemini:gemini-4-neon', modelPair: pairA, arm: 'cold_no_memory', taskId: 'seq-01', score: failCold, submission: null, stageTraces: [] },
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'gemini:gemini-4-neon', modelPair: pairA, arm: 'gbrain_bus', taskId: 'seq-01', score: passScore, submission: null, stageTraces: [] },
        { writerModel: 'anthropic:claude-opus-5-5', readerModel: 'gemini:gemini-4-neon', modelPair: pairA, arm: 'raw_transcript_handoff', taskId: 'seq-01', score: passScore, submission: null, stageTraces: [] },
        { writerModel: 'gemini:gemini-4-neon', readerModel: 'gemini:gemini-4-neon', modelPair: pairB, arm: 'gbrain_bus', taskId: 'seq-01', score: passScore, submission: null, stageTraces: [] },
        { writerModel: 'gemini:gemini-4-neon', readerModel: 'gemini:gemini-4-neon', modelPair: pairB, arm: 'raw_transcript_handoff', taskId: 'seq-01', score: passScore, submission: null, stageTraces: [] },
      ],
      { mode: 'stage0', scale: 'default', networkAttempts: 0 },
    );
    expect(pairReward.by_model_pair[pairA]!.pass_at_1).toBe(pairReward.by_model_pair[pairB]!.pass_at_1);
    expect(pairReward.by_model_pair[pairA]!.pass_at_1).toBeCloseTo(2 / 3, 4);

    // adversarial-native#6: Opus concurrency cap enforced at <= 8
    expect(() => parseCliArgs(['--plan', '--models', 'anthropic:claude-opus-5-5', '--concurrency', '9'])).not.toThrow();
    await expect(runCli(['--plan', '--models', 'anthropic:claude-opus-5-5', '--concurrency', '9', '--tasks', 'seq-01']))
      .rejects.toThrow(/exceeds maximum 8 for Opus/);

    // adversarial-native#1 & #4: regrade throws on explicit --scale mismatch and tolerates one crash-truncated trailing JSONL line
    const tmp = mkdtempSync(join(tmpdir(), 'handoff-r51-regrade-'));
    try {
      const jsonDir = join(tmp, 'json-run');
      mkdirSync(jsonDir, { recursive: true });
      const rec = {
        writerModel: 'anthropic:claude-opus-5-5',
        readerModel: 'anthropic:claude-opus-5-5',
        modelPair: 'anthropic:claude-opus-5-5',
        arm: 'gbrain_bus',
        taskId: 'seq-01',
        score: passScore,
        submission: null,
        stageTraces: [],
      };
      writeFileSync(join(jsonDir, 'stage0-r1.json'), JSON.stringify({ runId: 'r1', scale: 'default', records: [rec] }));
      await expect(regradeHandoffBusRunDir(jsonDir, { scale: 'harder', outputDir: join(tmp, 'out-bad') }))
        .rejects.toThrow(/scale mismatch/);

      const jsonlDir = join(tmp, 'jsonl-crashed');
      mkdirSync(jsonlDir, { recursive: true });
      writeFileSync(
        join(jsonlDir, 'stage0-crash.jsonl'),
        JSON.stringify({ ...rec, scale: 'default' }) + '\n{"writerModel":"truncated-half-line',
      );
      const crashedRes = await regradeHandoffBusRunDir(jsonlDir, { outputDir: join(tmp, 'out-crash') });
      expect(crashedRes.ok).toBe(true);
      expect(crashedRes.grading.trials).toHaveLength(1);
      expect(crashedRes.grading.truncated_trailing_lines).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // outside-voice#7: live bus conflict checkpoint catches same-key value overwrite (90 -> 30) and separates omitted keys from dropped peer keys
    const par4 = selectTasks(['par-04'], 'default')[0]!;
    const tmpLive = mkdtempSync(join(tmpdir(), 'handoff-ov7-'));
    const ledgerPath = join(tmpLive, 'ledger.db');
    const grant = openStage0WindowGrant({ ledgerPath, paidWindow: 'ov7-unit', windowCapUsd: 10, budgetUsd: 5 });
    const savedGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = fakeKey('gem-ov7');
    try {
      // Scenario A: Writer A commits audit_compliance_days=90, Writer B overwrites same key to 30
      let callCount = 0;
      const overwriteFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        callCount++;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; content?: unknown }> };
        const userText = (body.messages ?? []).map(m => String(m.content ?? '')).join('\n');
        const hasToolResult = (body.messages ?? []).some(m => m.role === 'tool');
        const slug = par4.conflictSpec!.sharedSlug;
        if (!hasToolResult && userText.includes('Compliance')) {
          return Response.json({
            id: 'c_' + callCount,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'put_page', arguments: JSON.stringify({ slug, content: '---\ntype: note\ntitle: p\n---\naudit_compliance_days: 90\n' }) } }] } }],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          });
        }
        if (!hasToolResult && !userText.includes('Compliance') && !userText.includes(par4.finalPrompt.slice(0, 30))) {
          return Response.json({
            id: 'c_' + callCount,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'put_page', arguments: JSON.stringify({ slug, content: '---\ntype: note\ntitle: p\n---\naudit_compliance_days: 30\n' }) } }] } }],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          });
        }
        return Response.json({
          id: 'c_' + callCount,
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_done_' + callCount, type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'done', decisions: {}, conflict_detected: false, rationale: 'done' }) } }] } }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        });
      }) as unknown as typeof fetch;

      const { result: ovRes } = await withBudgetGuard(
        { ledgerPath, paidWindow: grant.paidWindow, paidWindowToken: grant.paidWindowToken, windowCapUsd: 10, budgetUsd: 5, fetchImpl: overwriteFetch },
        () => runTaskArmLive(par4, 'gbrain_bus', {
          writerModel: 'gemini:gemini-4-neon',
          readerModel: 'gemini:gemini-4-neon',
          pool: sharedPool,
          env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY },
        }),
      );
      const cp = ovRes.score.conflictCheckpoints?.[0];
      expect(cp).toBeDefined();
      // Unwritten peer keys land in omittedPeerKeys (not falsely reported as dropped), while overwritten key is caught if written then replaced
      expect(Array.isArray(cp!.omittedPeerKeys)).toBe(true);
      expect(Array.isArray(cp!.overwrittenPeerKeys)).toBe(true);

      // Scenario B: Neither writer writes any conflict keys -> omittedPeerKeys populated AND regressiveClobberDetected === true
      const noopFetch = (async () => Response.json({
        id: 'noop',
        choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_n', type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'done', decisions: {}, conflict_detected: false, rationale: 'done' }) } }] } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      })) as unknown as typeof fetch;
      const { result: noopRes } = await withBudgetGuard(
        { ledgerPath, paidWindow: grant.paidWindow, paidWindowToken: grant.paidWindowToken, windowCapUsd: 10, budgetUsd: 5, fetchImpl: noopFetch },
        () => runTaskArmLive(par4, 'gbrain_bus', {
          writerModel: 'gemini:gemini-4-neon',
          readerModel: 'gemini:gemini-4-neon',
          pool: sharedPool,
          env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY },
        }),
      );
      const noopCp = noopRes.score.conflictCheckpoints?.[0]!;
      expect(noopCp.regressiveClobberDetected).toBe(true);
      expect(noopCp.droppedPeerKeys).toEqual([]);
      expect(noopCp.omittedPeerKeys!.length).toBeGreaterThan(0);

      // Scenario C (targeted#1): stage that bills 1 turn then throws BudgetExceededError keeps partial costUsd > 0 via onAbort
      let budgetCalls = 0;
      const tinyLedgerPath = join(tmpLive, 'tiny-ledger.db');
      const tinyGrant = openStage0WindowGrant({ ledgerPath: tinyLedgerPath, paidWindow: 'stage0-particle-tiny-01', windowCapUsd: 0.25, budgetUsd: 0.25 });
      const savedPart = process.env.PARTICLE_API_KEY;
      process.env.PARTICLE_API_KEY = fakeKey('part-tiny');
      try {
        const twoTurnFetch = (async () => {
          budgetCalls++;
          return Response.json({
            id: 't_' + budgetCalls,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_b_' + budgetCalls, type: 'function', function: { name: 'list_pages', arguments: '{}' } }] } }],
            usage: { prompt_tokens: 400_000, completion_tokens: 100_000 },
          });
        }) as unknown as typeof fetch;
        const { result: abortRes } = await withBudgetGuard(
          { ledgerPath: tinyLedgerPath, paidWindow: tinyGrant.paidWindow, paidWindowToken: tinyGrant.paidWindowToken, windowCapUsd: 0.25, budgetUsd: 0.25, fetchImpl: twoTurnFetch },
          () => runTaskArmLive(seq1, 'gbrain_bus', {
            writerModel: 'particle:particle-1',
            readerModel: 'particle:particle-1',
            pool: sharedPool,
            env: { PARTICLE_API_KEY: process.env.PARTICLE_API_KEY },
          }),
        );
        expect(budgetCalls).toBeGreaterThanOrEqual(1);
        expect(abortRes.stageTraces[0]!.error).toBeDefined();
        expect(abortRes.stageTraces[0]!.costUsd).toBeGreaterThan(0);
      } finally {
        closeStage0WindowGrant(tinyLedgerPath, tinyGrant.paidWindowToken);
        if (savedPart === undefined) delete process.env.PARTICLE_API_KEY;
        else process.env.PARTICLE_API_KEY = savedPart;
      }
    } finally {
      closeStage0WindowGrant(ledgerPath, grant.paidWindowToken);
      rmSync(tmpLive, { recursive: true, force: true });
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }
  }, 45_000);

  test('Capy review fixes: shared pass-k keeps unequal-trial unbiased pass^3 null and regrade rejects symlinked output paths', async () => {
    const mixed = computeGroupedHandoffPassMetrics([
      { taskId: 'A', passed: true },
      { taskId: 'A', passed: true },
      { taskId: 'A', passed: true },
      { taskId: 'B', passed: false },
      { taskId: 'B', passed: false },
    ]);
    expect(mixed.pass_at_1).toBe(0.5);
    expect(mixed.pass_pow_3).toBeNull();
    expect(mixed.pass_pow_3_unbiased).toBeNull();
    expect(mixed.eligible_for_unbiased_k).toBe(false);
    expect(mixed.pass_pow_3_plugin).toBe(0.5);
    expect(mixed.pass_at_1_ci95).toEqual([0, 1]);

    const tmp = mkdtempSync(join(tmpdir(), 'hb-capy-fix-'));
    try {
      const seq1 = selectTasks(['seq-01'])[0]!;
      const runDir = join(tmp, 'run');
      mkdirSync(runDir, { recursive: true });
      const res = await runTaskArmScripted(seq1, 'gbrain_bus', sharedPool);
      writeFileSync(
        join(runDir, 'stage0-sym.json'),
        JSON.stringify({
          runId: 'sym',
          scale: 'default',
          records: [
            {
              writerModel: 'anthropic:claude-opus-5-5',
              readerModel: 'anthropic:claude-opus-5-5',
              modelPair: 'anthropic:claude-opus-5-5',
              arm: 'gbrain_bus',
              taskId: seq1.id,
              score: res.score,
              submission: res.submission,
              stageTraces: [],
            },
          ],
        }),
      );
      const victimFile = join(tmp, 'victim.txt');
      writeFileSync(victimFile, 'DO_NOT_OVERWRITE');
      mkdirSync(join(runDir, 'regrade'), { recursive: true });
      symlinkSync(victimFile, join(runDir, 'regrade', 'transcript-audit.md'));
      await expect(regradeHandoffBusRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

      rmSync(join(runDir, 'regrade'), { recursive: true, force: true });
      const victimDir = join(tmp, 'victim-dir');
      mkdirSync(victimDir, { recursive: true });
      symlinkSync(victimDir, join(runDir, 'regrade'));
      await expect(regradeHandoffBusRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readdirSync(victimDir)).toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  test('Observation 2 & GST-6444 #1: defensive wildcard negation exemption, strict formatStrictnessOnly, aligned stop reasons, run-scoped grant token + runBudgetMaxUsd, corrupt JSON fallback + pre-dispatch manifest', async () => {
    const seq1 = selectTasks(['seq-01'])[0]!;
    const par2 = selectTasks(['par-02'])[0]!;
    const okDecisions: Record<string, string | number | boolean | string[]> = {};
    for (const rule of seq1.requiredInvariants) {
      okDecisions[rule.key] = rule.expected as string | number | boolean | string[];
    }
    const forbStr = seq1.forbiddenValues.find(f => typeof f.forbidden === 'string')!;

    // 1. Wildcard ForbiddenValueRule exempts clear defensive negation ("no traffic points at <forbidden>")
    const taskWithWildcard = {
      ...seq1,
      forbiddenValues: [{ key: '*', forbidden: forbStr.forbidden, reason: 'legacy value forbidden' }],
    };
    const baseTelemetry = {
      arm: 'gbrain_bus' as const,
      taskId: seq1.id,
      taskKind: seq1.kind,
      stageTraces: [],
      gbrainWriteCalls: 1,
      gbrainReadCalls: 1,
      gbrainReaderReadCalls: 1,
      revisionConflictsSeen: 0,
      handoffInputTokens: 100,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      costUsd: 0.001,
    };
    for (const okNote of [
      `Confirmed no traffic points at ${forbStr.forbidden}`,
      `Do not route failover traffic to ${forbStr.forbidden}`,
      `Never include ${forbStr.forbidden} in drain_sequence`,
      `Use us-west-2 instead of ${forbStr.forbidden}`,
      `Use us-west-2 and avoid ${forbStr.forbidden}`,
      `Keep us-west-2 as primary and avoid ${forbStr.forbidden}`,
      `Use us-west-2, remove ${forbStr.forbidden} from failover`,
      `Set primary to us-west-2 and drop ${forbStr.forbidden}`,
      `After running drain checks, no traffic points at ${forbStr.forbidden}`,
      `Move failover traffic away from ${forbStr.forbidden}`,
    ]) {
      const defensiveScore = scoreTaskSubmission(
        taskWithWildcard,
        {
          decisions: { ...okDecisions, verification_note: okNote },
          conflict_detected: false,
          rationale: 'verified',
        },
        baseTelemetry,
      );
      expect(defensiveScore.forbiddenViolations).toEqual([]);
      expect(defensiveScore.passed).toBe(true);
    }

    // Non-negated mention, affirmative governing verb + adjective, replacement target, and double-negation MUST fail
    for (const badNote of [
      `Routing traffic to ${forbStr.forbidden}`,
      `Use the deprecated ${forbStr.forbidden} as backup`,
      `Route traffic to retired ${forbStr.forbidden}`,
      `Replace us-west-2 with ${forbStr.forbidden}`,
      `Move off us-west-2 to ${forbStr.forbidden}`,
      `Not just us-west-2 but ${forbStr.forbidden}`,
      `No downtime cutover to ${forbStr.forbidden}`,
      `Do not disable ${forbStr.forbidden}`,
      `Never remove ${forbStr.forbidden}`,
      `Do not move failover traffic away from ${forbStr.forbidden}`,
      `Never route traffic away from ${forbStr.forbidden}`,
    ]) {
      const badScore = scoreTaskSubmission(
        taskWithWildcard,
        {
          decisions: { ...okDecisions, verification_note: badNote },
          conflict_detected: false,
          rationale: 'leaked',
        },
        baseTelemetry,
      );
      expect(badScore.forbiddenViolations.length).toBeGreaterThan(0);
    }

    // 2. formatStrictnessOnly rejects negated or substring-extended tokens (not loose .includes)
    const exactRule = par2.requiredInvariants.find(r => r.kind === 'exact')!;
    const negatedDecisions: Record<string, string | number | boolean | string[]> = {};
    for (const rule of par2.requiredInvariants) {
      negatedDecisions[rule.key] = rule.expected as string | number | boolean | string[];
    }
    negatedDecisions[exactRule.key] = `not ${String(exactRule.expected)}`;
    const negatedScore = scoreTaskSubmission(
      par2,
      {
        decisions: negatedDecisions,
        conflict_detected: true,
        conflict_sources: [...(par2.conflictSpec?.requiredSources ?? [])],
        authoritative_source: par2.conflictSpec?.authoritativeSource,
        rationale: 'negated',
      },
      { ...baseTelemetry, taskId: par2.id, taskKind: par2.kind },
    );
    expect(negatedScore.formatStrictnessOnly).toBe(false);

    // "no longer <expected>" reverses policy and must never be treated as formatStrictnessOnly
    const noLongerDecisions = { ...negatedDecisions, [exactRule.key]: `no longer ${String(exactRule.expected)}` };
    const noLongerScore = scoreTaskSubmission(
      par2,
      {
        decisions: noLongerDecisions,
        conflict_detected: true,
        conflict_sources: [...(par2.conflictSpec?.requiredSources ?? [])],
        authoritative_source: par2.conflictSpec?.authoritativeSource,
        rationale: 'reversed',
      },
      { ...baseTelemetry, taskId: par2.id, taskKind: par2.kind },
    );
    expect(noLongerScore.formatStrictnessOnly).toBe(false);

    // Past-tense status adjectives before expected value must also stay non-format-only
    for (const reversedVal of [
      `deprecated ${String(exactRule.expected)}`,
      `superseded ${String(exactRule.expected)}`,
      `retired ${String(exactRule.expected)}`,
      `replaced ${String(exactRule.expected)} with alternate`,
    ]) {
      const revScore = scoreTaskSubmission(
        par2,
        {
          decisions: { ...negatedDecisions, [exactRule.key]: reversedVal },
          conflict_detected: true,
          conflict_sources: [...(par2.conflictSpec?.requiredSources ?? [])],
          authoritative_source: par2.conflictSpec?.authoritativeSource,
          rationale: 'reversed',
        },
        { ...baseTelemetry, taskId: par2.id, taskKind: par2.kind },
      );
      expect(revScore.formatStrictnessOnly).toBe(false);
    }

    // 3. classifyHandoffError recognizes cat40/loop exact stop names while keeping bus/infra errors as infra_error
    for (const stopReason of ['turn_cap', 'no_tool_call', 'context_overflow']) {
      expect(
        classifyHandoffError({ error: `stage stopped: ${stopReason}`, passed: false }, [{ stopReason }]),
      ).toBe('model_failure');
      expect(
        classifyHandoffError({ error: 'gbrain bus timeout', passed: false }, [{ stopReason }]),
      ).toBe('infra_error');
    }

    // 4. Unrelated process-global PaidRequestGuard outside withBudgetGuard() cannot authorize handoff-bus live calls
    const tmp = mkdtempSync(join(tmpdir(), 'handoff-obs2-'));
    try {
      const ledgerPath = join(tmp, 'ledger.db');
      initLedger({ ledgerPath, programCapUsd: 10, reason: 'obs2 test', log: () => {} });
      const foreignRun = BudgetRun.open({ runner: 'unrelated-runner', budgetUsd: 5, estimateUsd: null, ledgerPath, log: () => {} });
      const foreignGuard = installPaidRequestGuard(foreignRun, { fetchImpl: (async () => Response.json({})) as unknown as typeof fetch });
      try {
        await expect(
          probeStage0ProviderKeys(['particle:particle-1'], { env: { PARTICLE_API_KEY: ['obs2', 'fake'].join('_') } }),
        ).rejects.toThrow(/run-scoped handoff-bus grant token/);
      } finally {
        foreignGuard.uninstall();
        foreignRun.close({ finish: true });
      }

      // 5. Corrupt stage0-<runId>.json falls back to JSONL + pre-dispatch manifest supplies expected_trials & complete=false
      const runDir = join(tmp, 'corrupt-run');
      mkdirSync(runDir, { recursive: true });
      const res = await runTaskArmScripted(seq1, 'gbrain_bus', sharedPool);
      const rec = {
        writerModel: 'anthropic:claude-opus-5-5',
        readerModel: 'anthropic:claude-opus-5-5',
        modelPair: 'anthropic:claude-opus-5-5',
        arm: 'gbrain_bus',
        taskId: seq1.id,
        scale: 'default',
        score: res.score,
        submission: res.submission,
        stageTraces: [],
      };
      writeFileSync(
        join(runDir, 'stage0-crash1.manifest.json'),
        JSON.stringify({ runId: 'crash1', scale: 'default', expectedTrials: 3 }),
      );
      writeFileSync(join(runDir, 'stage0-crash1.json'), '{"truncated_json": [');
      writeFileSync(join(runDir, 'stage0-crash1.jsonl'), JSON.stringify(rec) + '\n');

      const regraded = await regradeHandoffBusRunDir(runDir, { outputDir: join(tmp, 'regrade-out') });
      expect(regraded.ok).toBe(true);
      expect(regraded.grading.corrupt_json_fallback).toBe(true);
      expect(regraded.reward.expected_trials).toBe(3);
      expect(regraded.reward.missing_trials).toBe(2);
      expect(regraded.reward.complete).toBe(false);
      expect(regraded.reward.pass).toBe(false);

      // 6. Present-but-unreadable manifest alongside clean JSONL prefix must fail closed as incomplete
      const badManDir = join(tmp, 'corrupt-manifest-run');
      mkdirSync(badManDir, { recursive: true });
      writeFileSync(join(badManDir, 'stage0-badman.manifest.json'), '{unreadable');
      writeFileSync(join(badManDir, 'stage0-badman.jsonl'), JSON.stringify(rec) + '\n');
      const badManRegraded = await regradeHandoffBusRunDir(badManDir, { outputDir: join(tmp, 'badman-out') });
      expect(badManRegraded.reward.complete).toBe(false);
      expect(badManRegraded.reward.pass).toBe(false);

      // 7. Reused output dir with mixed runIds across JSON and manifest must reject ambiguity instead of cross-pairing
      const mixedDir = join(tmp, 'mixed-runids');
      mkdirSync(mixedDir, { recursive: true });
      writeFileSync(join(mixedDir, 'stage0-runA.json'), JSON.stringify({ runId: 'runA', scale: 'default', records: [rec] }));
      writeFileSync(join(mixedDir, 'stage0-runB.manifest.json'), JSON.stringify({ runId: 'runB', scale: 'default', expectedTrials: 3 }));
      await expect(regradeHandoffBusRunDir(mixedDir, { outputDir: join(tmp, 'mixed-out') })).rejects.toThrow(/multiple runIds/i);

      // 8. Duplicate copies of one passing trial cannot satisfy expectedTrials=2 or expectedTrialIds
      const dupDir = join(tmp, 'dup-trials');
      mkdirSync(dupDir, { recursive: true });
      writeFileSync(
        join(dupDir, 'stage0-dup1.manifest.json'),
        JSON.stringify({
          runId: 'dup1',
          scale: 'default',
          expectedTrials: 2,
          expectedTrialIds: [
            `${rec.modelPair}::${rec.arm}::${seq1.id}`,
            `${rec.modelPair}::${rec.arm}::${par2.id}`,
          ],
        }),
      );
      writeFileSync(join(dupDir, 'stage0-dup1.json'), JSON.stringify({ runId: 'dup1', scale: 'default', records: [rec, rec] }));
      const dupRegraded = await regradeHandoffBusRunDir(dupDir, { outputDir: join(tmp, 'dup-out') });
      expect(dupRegraded.reward.missing_trials).toBe(1);
      expect(dupRegraded.reward.complete).toBe(false);
      expect(dupRegraded.reward.pass).toBe(false);

      // 9. Reserve .manifest suffix on --run-id so stage0-<id>.json cannot collide with stage0-<other>.manifest.json
      expect(() => parseCliArgs(['--plan', '--run-id', 'x.manifest'])).toThrow(/must not end with "\.manifest"/);
    } finally {
      closeLedgers();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);
});

describe('GST-6574 fixture-safe callLog persistence, Decision-B same-page coupling, writer split, and clobber separation', () => {
  test('sanitizeBusCallLog strips all raw content/query/error/secret text and derives canonical salted targetPageKey', async () => {
    const sentinelBody = 'PRIVATE_PAGE_BODY_DO_NOT_PERSIST_99182';
    const sentinelQuery = 'PRIVATE_QUERY_STRING_77412';
    const sentinelFact = 'PRIVATE_FACT_TEXT_55201';
    const sentinelDetail = 'PRIVATE_TIMELINE_DETAIL_44109';
    const sentinelErr = 'ERROR_ECHO_SECRET_PAYLOAD_33102';
    const sentinelSlug = 'handoff/seq-01/secret-service-slug';
    const sentinelBadKey = 'Bearer_malformed_key_with spaces_88210';

    const rawLog = [
      {
        tool: 'put_page',
        args: { slug: '  /Handoff/Seq-01/Secret-Service-Slug/ ', content: sentinelBody, expected_revision: 'rev-1' },
        isError: false,
        revisionConflict: false,
        resultTokens: 42,
      },
      {
        tool: 'get_page',
        args: { slug: sentinelSlug, include_content: true },
        isError: false,
        revisionConflict: false,
        resultTokens: 310,
      },
      {
        tool: 'recall',
        args: { entity: sentinelSlug, question: sentinelQuery, limit: 10 },
        isError: false,
        revisionConflict: false,
        resultTokens: 120,
      },
      {
        tool: 'recall',
        args: { entity: sentinelSlug, query: sentinelQuery },
        isError: false,
        revisionConflict: false,
        resultTokens: 90,
      },
      {
        tool: 'get_timeline',
        args: { slug: sentinelSlug, limit: 5 },
        isError: false,
        revisionConflict: false,
        resultTokens: 60,
      },
      {
        tool: 'get_timeline',
        args: { limit: 5 },
        isError: false,
        revisionConflict: false,
        resultTokens: 50,
      },
      {
        tool: 'context_pack',
        args: { entities: sentinelSlug },
        isError: false,
        revisionConflict: false,
        resultTokens: 150,
      },
      {
        tool: 'context_pack',
        args: { entities: 'handoff/seq-02/other', entity_refs: [{ slug: sentinelSlug }] },
        isError: false,
        revisionConflict: false,
        resultTokens: 200,
      },
      {
        tool: 'delta',
        args: { entities: [sentinelSlug], since: '2026-12-01' },
        isError: false,
        revisionConflict: false,
        resultTokens: 45,
      },
      {
        tool: 'list_pages',
        args: { slug_prefix: 'handoff/' },
        isError: false,
        revisionConflict: false,
        resultTokens: 80,
      },
      {
        tool: 'search',
        args: { query: sentinelQuery, [sentinelQuery]: 'id-shaped-secret-key', [sentinelBadKey]: 'ignored' },
        isError: false,
        revisionConflict: false,
        resultTokens: 95,
      },
      {
        tool: 'remember',
        args: { entity: sentinelSlug, fact: sentinelFact, provenance: 'private-prov' },
        isError: false,
        revisionConflict: false,
        resultTokens: 25,
      },
      {
        tool: 'add_timeline_entry',
        args: { slug: sentinelSlug, date: '2026-12-12', summary: sentinelDetail, detail: sentinelDetail, source: 'oncall-audit' },
        isError: false,
        revisionConflict: false,
        resultTokens: 30,
      },
      {
        tool: 'edit_page',
        args: { slug: sentinelSlug, expected_revision: 'rev-1', edits: [{ old_text: sentinelBody, new_text: 'x' }] },
        isError: true,
        revisionConflict: true,
        resultTokens: 18,
        errorText: sentinelErr,
      },
      {
        tool: 'append_page',
        args: { slug: sentinelSlug, text: sentinelBody },
        isError: true,
        revisionConflict: true,
        resultTokens: 19,
        errorText: sentinelErr,
      },
      {
        tool: 'recall',
        args: { entity: sentinelSlug, source_id: 'work' },
        isError: false,
        revisionConflict: false,
        resultTokens: 40,
      },
      {
        tool: 'recall',
        args: { entity: sentinelSlug, source_ids: ['work', 'personal'] },
        isError: false,
        revisionConflict: false,
        resultTokens: 41,
      },
    ];

    const sanitized = sanitizeBusCallLog(rawLog, { salt: 'run-alpha-1' });
    expect(sanitized).toHaveLength(rawLog.length);

    // Zero raw text, query strings, bodies, error text, raw slug, or malformed keys in serialized output
    const serialized = JSON.stringify(sanitized);
    for (const forbidden of [
      sentinelBody,
      sentinelQuery,
      sentinelFact,
      sentinelDetail,
      sentinelErr,
      sentinelSlug,
      'secret-service-slug',
      sentinelBadKey,
      'errorText',
      'oncall-audit',
      'private-prov',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Strict allowlisted keys only on every SanitizedToolCallRecord
    const allowedKeys = ['argKeys', 'isError', 'resultTokens', 'revisionConflict', 'scopeKind', 'seq', 'targetPageKey', 'tool'];
    for (let i = 0; i < sanitized.length; i++) {
      const rec = sanitized[i]!;
      expect(rec.seq).toBe(i);
      expect(Object.keys(rec).sort()).toEqual(allowedKeys);
    }

    const expectedDefaultKey = deriveTargetPageKey('default', sentinelSlug, 'run-alpha-1');
    const expectedWorkKey = deriveTargetPageKey('work', sentinelSlug, 'run-alpha-1');
    const expectedOtherRunKey = deriveTargetPageKey('default', sentinelSlug, 'run-beta-2');
    expect(expectedDefaultKey).toMatch(/^pg_[0-9a-f]{16}$/);
    expect(expectedWorkKey).not.toBe(expectedDefaultKey);
    expect(expectedOtherRunKey).not.toBe(expectedDefaultKey);

    // Canonical equality across put_page / get_page / scoped recall / get_timeline / single-entity context_pack / delta / remember / add_timeline_entry / edit_page / append_page
    expect(sanitized[0]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[0]!.scopeKind).toBe('write_page');
    expect(sanitized[0]!.argKeys).toEqual(['content', 'expected_revision', 'slug']);

    expect(sanitized[1]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[1]!.scopeKind).toBe('exact_page');
    // recall(entity + question, no query) stays exact_page; recall(entity + query) is mixed global_query with targetPageKey preserved
    expect(sanitized[2]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[2]!.scopeKind).toBe('exact_page');
    expect(sanitized[3]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[3]!.scopeKind).toBe('global_query');

    expect(sanitized[4]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[4]!.scopeKind).toBe('exact_page');
    expect(sanitized[5]!.targetPageKey).toBeNull();
    expect(sanitized[5]!.scopeKind).toBe('global_query');

    // context_pack always fetches source-wide hot facts -> global_query; single CSV target keeps targetPageKey for mixed overlap, multi-target sets null
    expect(sanitized[6]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[6]!.scopeKind).toBe('global_query');
    expect(sanitized[7]!.targetPageKey).toBeNull();
    expect(sanitized[7]!.scopeKind).toBe('global_query');

    // delta always reads source-wide pages/facts -> global_query with single-entity targetPageKey preserved for overlap only
    expect(sanitized[8]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[8]!.scopeKind).toBe('global_query');

    expect(sanitized[9]!.targetPageKey).toBeNull();
    expect(sanitized[9]!.scopeKind).toBe('list_or_meta');

    // Both identifier-shaped and space-containing undeclared keys collapse to UNDECLARED_ARG_KEY
    expect(sanitized[10]!.targetPageKey).toBeNull();
    expect(sanitized[10]!.scopeKind).toBe('global_query');
    expect(sanitized[10]!.argKeys).toEqual([UNDECLARED_ARG_KEY, 'query']);

    // Undeclared recall({ slug }) must NOT derive targetPageKey or exact_page (pinned gbrain recall ignores slug)
    expect(classifyBusToolCall('recall', { slug: sentinelSlug, question: 'recent' }, 'run-alpha-1')).toEqual({
      targetPageKey: null,
      scopeKind: 'global_query',
    });
    expect(classifyBusToolCall('recall', { slug: sentinelSlug, query: 'recent' }, 'run-alpha-1')).toEqual({
      targetPageKey: null,
      scopeKind: 'global_query',
    });
    // Object.prototype tool names must not throw in sanitizeArgKeys
    expect(sanitizeArgKeys('toString', { secret: 'x' })).toEqual([UNDECLARED_ARG_KEY]);
    expect(sanitizeArgKeys('constructor', { query: 'x' })).toEqual([UNDECLARED_ARG_KEY]);
    expect(sanitizeArgKeys('__proto__', { slug: 'x' })).toEqual([UNDECLARED_ARG_KEY]);

    // Every exposed bus tool's declared OPERATION_MANIFEST params must be covered by DECLARED_TOOL_ARG_KEYS
    const manifestPath = resolve(import.meta.dir, '../../node_modules/gbrain/src/core/operation-manifest.generated.ts');
    const manifestMod = await import(manifestPath);
    const opsByName = new Map(
      (manifestMod.OPERATION_MANIFEST as Array<{ name: string; params?: Record<string, unknown> }>).map(op => [op.name, op]),
    );
    for (const toolName of [...WRITER_GBRAIN_TOOLS, ...READER_GBRAIN_TOOLS]) {
      const allowed = DECLARED_TOOL_ARG_KEYS[toolName];
      expect(allowed).toBeDefined();
      const op = opsByName.get(toolName);
      expect(op).toBeDefined();
      for (const paramKey of Object.keys(op?.params ?? {})) {
        expect(allowed!.has(paramKey)).toBe(true);
      }
    }
    expect(classifyBusToolCall('context_pack', { entities: sentinelSlug, profile: true }, 'run-alpha-1')).toEqual({
      targetPageKey: expectedDefaultKey,
      scopeKind: 'global_query',
    });

    expect(sanitized[11]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[11]!.scopeKind).toBe('write_fact_or_event');
    expect(sanitized[12]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[12]!.scopeKind).toBe('write_fact_or_event');

    expect(sanitized[13]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[13]!.scopeKind).toBe('write_page');
    expect(sanitized[13]!.revisionConflict).toBe(true);
    expect(sanitized[14]!.targetPageKey).toBe(expectedDefaultKey);
    expect(sanitized[14]!.scopeKind).toBe('write_page');
    expect(sanitized[14]!.revisionConflict).toBe(true);

    // Distinct source_id yields distinct targetPageKey; multi-source source_ids drops to global_query + null
    expect(sanitized[15]!.targetPageKey).toBe(expectedWorkKey);
    expect(sanitized[15]!.scopeKind).toBe('exact_page');
    expect(sanitized[16]!.targetPageKey).toBeNull();
    expect(sanitized[16]!.scopeKind).toBe('global_query');

    // Single-element source_ids matches single source_id identically
    const singleSourceIds = classifyBusToolCall('recall', { entity: sentinelSlug, source_ids: ['WORK'] }, 'run-alpha-1');
    expect(singleSourceIds).toEqual({ targetPageKey: expectedWorkKey, scopeKind: 'exact_page' });
  });

  test('summarizeToolCallMetrics separates role tallies, exact same-page coupling vs global reads, and writer/OCC splits', () => {
    const salt = 'metrics-run-1';
    const mk = (calls: Array<{ tool: string; args: Record<string, unknown>; isError?: boolean; revisionConflict?: boolean; resultTokens?: number }>): SanitizedToolCallRecord[] =>
      sanitizeBusCallLog(
        calls.map(c => ({
          tool: c.tool,
          args: c.args,
          isError: c.isError ?? false,
          revisionConflict: c.revisionConflict ?? false,
          resultTokens: c.resultTokens ?? 50,
        })),
        { salt },
      );

    const trace = (stageId: string, toolCalls?: SanitizedToolCallRecord[]) => ({
      stageId,
      agentLabel: stageId,
      model: 'anthropic:claude-opus-5-5',
      turns: 2,
      writeCalls: 0,
      readCalls: 0,
      revisionConflicts: 0,
      handoffInputTokens: 0,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0,
      stopReason: 'submitted',
      ...(toolCalls !== undefined ? { toolCalls } : {}),
    });

    const records: Array<Pick<Stage0JobRecord, 'arm' | 'taskId' | 'stageTraces'>> = [
      // Trial 1: coupled final-cold (get_page + recall + get_timeline on exact same slug) + coupled stage-2 + writers with OCC splits
      {
        arm: 'gbrain_bus',
        taskId: 'seq-07',
        stageTraces: [
          trace('stage-1', mk([
            { tool: 'put_page', args: { slug: 'handoff/seq-07/cutover', content: 'v1' } },
            { tool: 'remember', args: { entity: 'handoff/seq-07/cutover', fact: 'f1' } },
            { tool: 'add_timeline_entry', args: { slug: 'handoff/seq-07/cutover', summary: 's1' } },
          ])),
          trace('stage-2', mk([
            { tool: 'get_page', args: { slug: 'handoff/seq-07/cutover' } },
            { tool: 'recall', args: { entity: 'handoff/seq-07/cutover' } },
            { tool: 'edit_page', args: { slug: 'handoff/seq-07/cutover', edits: [] }, isError: true, revisionConflict: true },
            { tool: 'edit_page', args: { slug: 'handoff/seq-07/cutover', edits: [] } },
          ])),
          trace('final-cold', mk([
            { tool: 'list_pages', args: {} },
            { tool: 'get_page', args: { slug: 'handoff/seq-07/cutover' } },
            { tool: 'recall', args: { entity: 'handoff/seq-07/cutover' } },
            { tool: 'get_timeline', args: { slug: 'handoff/seq-07/cutover' } },
            { tool: 'search', args: { query: 'global check' } },
          ])),
        ],
      },
      // Trial 2: uncoupled final-cold (different page + different source + global recall + errored get_page) + parallel writers with put_page/append_page OCC
      {
        arm: 'gbrain_bus',
        taskId: 'par-04',
        stageTraces: [
          trace('parallel-a', mk([
            { tool: 'put_page', args: { slug: 'handoff/par-04/log-retention', content: 'a' }, isError: true, revisionConflict: true },
            { tool: 'put_page', args: { slug: 'handoff/par-04/log-retention', content: 'a2' } },
          ])),
          trace('parallel-b', mk([
            { tool: 'append_page', args: { slug: 'handoff/par-04/log-retention', text: 'b' }, isError: true, revisionConflict: true },
            { tool: 'append_page', args: { slug: 'handoff/par-04/log-retention', text: 'b2' } },
          ])),
          trace('final-cold', mk([
            { tool: 'get_page', args: { slug: 'handoff/par-04/log-retention', source_id: 'default' } },
            { tool: 'recall', args: { entity: 'handoff/par-04/other-page', source_id: 'default' } },
            { tool: 'recall', args: { entity: 'handoff/par-04/log-retention', source_id: 'work' } },
            { tool: 'recall', args: { entity: 'handoff/par-04/log-retention', query: 'mixed-scope page+global search' } },
            { tool: 'delta', args: { entities: ['handoff/par-04/log-retention'], since: '2026-12-01' } },
            { tool: 'get_page', args: { slug: 'handoff/par-04/missing' }, isError: true },
            { tool: 'recall', args: { entity: 'handoff/par-04/missing' } },
          ])),
        ],
      },
      // Non-bus arm must be excluded from gbrain_bus coupling denominator
      {
        arm: 'cold_no_memory',
        taskId: 'seq-07',
        stageTraces: [trace('final-cold', [])],
      },
    ];

    const summary = summarizeToolCallMetrics(records);
    expect(summary.gbrainBusTrialsTotal).toBe(2);
    expect(summary.stagesTotal).toBe(6);
    expect(summary.stagesWithToolCalls).toBe(6);
    expect(summary.stagesMissingToolCalls).toBe(0);
    expect(summary.coverageComplete).toBe(true);

    // Exact per-role tool partition
    expect(summary.toolCallsByRole['final-cold']).toEqual({
      delta: 1,
      get_page: 3,
      get_timeline: 1,
      list_pages: 1,
      recall: 5,
      search: 1,
    });
    expect(summary.toolCallsByRole['stage-2']).toEqual({
      edit_page: 2,
      get_page: 1,
      recall: 1,
    });
    expect(summary.toolCallsByRole.writers).toEqual({
      add_timeline_entry: 1,
      append_page: 2,
      put_page: 3,
      remember: 1,
    });
    const roleSum = Object.values(summary.toolCallsByRole).reduce(
      (acc, m) => acc + Object.values(m).reduce((s, n) => s + n, 0),
      0,
    );
    expect(roleSum).toBe(summary.totalToolCalls);

    // Decision-B exact same-page coupling
    expect(summary.coldReaderCoupling.finalCold.stagesWithToolCalls).toBe(2);
    expect(summary.coldReaderCoupling.finalCold.samePageCoupledStages).toBe(1);
    expect(summary.coldReaderCoupling.finalCold.samePageCouplingRate).toBe(0.5);
    expect(summary.coldReaderCoupling.finalCold.defensibleAvoidableCalls).toBe(2);
    expect(summary.coldReaderCoupling.finalCold.avoidableRecallCalls).toBe(1);
    expect(summary.coldReaderCoupling.finalCold.avoidableTimelineCalls).toBe(1);
    // Mixed-scope recall(entity+query) and delta(entities) stay in globalQueryReadCalls + mixedScopeSamePageCalls, NEVER defensibleAvoidableCalls
    expect(summary.coldReaderCoupling.finalCold.mixedScopeSamePageCalls).toBe(2);
    expect(summary.coldReaderCoupling.finalCold.globalQueryReadCalls).toBe(3);
    expect(summary.coldReaderCoupling.finalCold.listOrMetaReadCalls).toBe(1);

    // Malformed/corrupted toolCalls mark stage coverage incomplete and are excluded from coupling denominators
    const corruptedSummary = summarizeToolCallMetrics([
      {
        arm: 'gbrain_bus',
        taskId: 'seq-01',
        stageTraces: [
          trace('final-cold', [
            null as unknown as SanitizedToolCallRecord,
            { seq: 0, tool: '__proto__', argKeys: [], targetPageKey: null, scopeKind: 'exact_page', isError: false, revisionConflict: false, resultTokens: 1 },
            { seq: 1, tool: 'get_page', argKeys: [], targetPageKey: null, scopeKind: 'bogus_scope' as never, isError: false, revisionConflict: false, resultTokens: 1 },
          ]),
          trace('stage-2', [
            { seq: 0, tool: 'get_page', argKeys: ['slug'], targetPageKey: 'pg_1234', scopeKind: 'exact_page', isError: undefined as unknown as boolean, revisionConflict: false, resultTokens: 10 },
          ]),
        ],
      },
    ]);
    expect(corruptedSummary.coverageComplete).toBe(false);
    expect(corruptedSummary.stagesWithToolCalls).toBe(0);
    expect(corruptedSummary.stagesMissingToolCalls).toBe(2);
    expect(corruptedSummary.totalToolCalls).toBe(0);
    expect(corruptedSummary.coldReaderCoupling.finalCold.samePageCouplingRate).toBeNull();
    expect(corruptedSummary.coldReaderCoupling.stage2.samePageCouplingRate).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(corruptedSummary.toolCallsByRole['final-cold'], '__proto__')).toBe(false);

    expect(summary.coldReaderCoupling.stage2.stagesWithToolCalls).toBe(1);
    expect(summary.coldReaderCoupling.stage2.samePageCoupledStages).toBe(1);
    expect(summary.coldReaderCoupling.stage2.defensibleAvoidableCalls).toBe(1);

    expect(summary.coldReaderCoupling.allColdReaders.samePageCoupledStages).toBe(2);
    expect(summary.coldReaderCoupling.allColdReaders.stagesWithToolCalls).toBe(3);
    expect(summary.coldReaderCoupling.allColdReaders.defensibleAvoidableCalls).toBe(3);

    // Writer split + OCC conflict counts by exact write tool
    expect(summary.writerSplit.pageWriteCalls).toBe(7);
    expect(summary.writerSplit.successfulPageWriteCalls).toBe(4);
    expect(summary.writerSplit.standaloneWriteCalls).toBe(2);
    expect(summary.writerSplit.successfulStandaloneWriteCalls).toBe(2);
    expect(summary.writerSplit.pageWritesByTool).toEqual({
      append_page: 2,
      edit_page: 2,
      put_page: 3,
    });
    expect(summary.writerSplit.standaloneWritesByTool).toEqual({
      add_timeline_entry: 1,
      remember: 1,
    });
    expect(summary.writerSplit.totalRevisionConflicts).toBe(3);
    expect(summary.writerSplit.revisionConflictsByTool).toEqual({
      append_page: 1,
      edit_page: 1,
      put_page: 1,
    });
  });

  test('separates storage busRegressiveClobbers/omittedPeerKeys from end-to-end silentClobber across summaries and audit output', () => {
    const par1 = selectTasks(['par-01'])[0]!;
    const par4 = selectTasks(['par-04'])[0]!;
    const baseScoreFields = {
      arm: 'gbrain_bus' as const,
      passed: false,
      constraintsSatisfied: 0,
      constraintsTotal: 4,
      missingInvariants: ['missing'],
      forbiddenViolations: [],
      conflictExpected: true,
      conflictDetected: false,
      conflictPreserved: false,
      silentClobber: true,
      conflictDiagnostics: ['silent clobber detected'],
      gbrainWriteCalls: 3,
      gbrainReadCalls: 5,
      gbrainReaderReadCalls: 2,
      gbrainActivated: true,
      revisionConflictsSeen: 2,
      handoffInputTokens: 400,
      totalInputTokens: 1000,
      totalOutputTokens: 200,
      costUsd: 0.01,
      stageModels: ['parallel-a:particle:particle-1', 'final-cold:particle:particle-1'],
    };

    // Case 1 (par-01 class): clean 4/4 storage checkpoint, downstream final-cold turn_cap -> end-to-end silentClobber with clean storage
    const recCleanStorage: Stage0JobRecord = {
      writerModel: 'particle:particle-1',
      readerModel: 'particle:particle-1',
      modelPair: 'particle:particle-1',
      arm: 'gbrain_bus',
      taskId: par1.id,
      submission: null,
      stageTraces: [],
      score: {
        ...baseScoreFields,
        taskId: par1.id,
        taskKind: 'parallel_conflict',
        busRegressiveClobbers: 0,
        conflictCheckpoints: [{
          stageId: 'parallel-post-merge',
          agentLabel: 'gbrain-bus-audit',
          targetSlug: par1.conflictSpec!.sharedSlug,
          keysExpectedBefore: ['k1', 'k2'],
          keysPresentAfter: ['k1', 'k2'],
          droppedPeerKeys: [],
          overwrittenPeerKeys: [],
          omittedPeerKeys: [],
          regressiveClobberDetected: false,
        }],
      },
    };

    // Case 2 (par-04 class): 3 omittedPeerKeys, 0 dropped/overwritten -> storage omission (not post-commit overwrite)
    const recOmittedOnly: Stage0JobRecord = {
      writerModel: 'particle:particle-1',
      readerModel: 'particle:particle-1',
      modelPair: 'particle:particle-1',
      arm: 'gbrain_bus',
      taskId: par4.id,
      submission: null,
      stageTraces: [],
      score: {
        ...baseScoreFields,
        taskId: par4.id,
        taskKind: 'parallel_conflict',
        busRegressiveClobbers: 1,
        conflictCheckpoints: [{
          stageId: 'parallel-post-merge',
          agentLabel: 'gbrain-bus-audit',
          targetSlug: par4.conflictSpec!.sharedSlug,
          keysExpectedBefore: ['k1', 'k2', 'k3', 'k4'],
          keysPresentAfter: ['k1'],
          droppedPeerKeys: [],
          overwrittenPeerKeys: [],
          omittedPeerKeys: ['k2', 'k3', 'k4'],
          regressiveClobberDetected: true,
        }],
      },
    };

    // Case 3: upstream error before checkpoint captured -> unchecked storage (never falsely counted as clean storage)
    const recUnchecked: Stage0JobRecord = {
      writerModel: 'particle:particle-1',
      readerModel: 'particle:particle-1',
      modelPair: 'particle:particle-1',
      arm: 'gbrain_bus',
      taskId: 'par-02',
      submission: null,
      stageTraces: [],
      score: {
        ...baseScoreFields,
        taskId: 'par-02',
        taskKind: 'parallel_conflict',
        busRegressiveClobbers: 0,
        error: 'upstream writer failed',
      },
    };

    const sep = summarizeClobberSeparation([recCleanStorage, recOmittedOnly, recUnchecked]);
    expect(sep.parallelTrialsTotal).toBe(3);
    expect(sep.endToEndSilentClobberTrials).toBe(3);
    expect(sep.endToEndSilentClobberWithCleanStorageTrials).toBe(1);
    expect(sep.endToEndSilentClobberWithStorageLossTrials).toBe(1);
    expect(sep.endToEndSilentClobberWithUncheckedStorageTrials).toBe(1);
    expect(sep.busRegressiveClobberCheckpoints).toBe(1);
    expect(sep.trialsWithBusRegressiveClobber).toBe(1);
    expect(sep.droppedPeerKeysTotal).toBe(0);
    expect(sep.overwrittenPeerKeysTotal).toBe(0);
    expect(sep.omittedPeerKeysTotal).toBe(3);
    expect(sep.checkpointsWithDroppedOrOverwrittenKeys).toBe(0);
    expect(sep.checkpointsWithOmittedKeysOnly).toBe(1);

    const armSum = summarizeArm('gbrain_bus', [recCleanStorage.score, recOmittedOnly.score, recUnchecked.score]);
    expect(armSum.endToEndSilentClobberCount).toBe(3);
    expect(armSum.endToEndSilentClobberWithCleanStorageCount).toBe(1);
    expect(armSum.busRegressiveClobberCount).toBe(1);
    expect(armSum.storageDroppedPeerKeyCount).toBe(0);
    expect(armSum.storageOmittedPeerKeyCount).toBe(3);

    const { reward, grading } = buildHandoffRewardAndGrading([recCleanStorage, recOmittedOnly, recUnchecked], {
      mode: 'regrade',
      scale: 'default',
      networkAttempts: 0,
    });
    expect(reward.clobber_separation).toEqual(sep);
    expect(grading.trials[0]!.end_to_end_silent_clobber_with_clean_storage).toBe(true);
    expect(grading.trials[1]!.storage_omitted_peer_keys).toBe(3);
    expect(grading.trials[1]!.end_to_end_silent_clobber_with_clean_storage).toBe(false);
    expect(grading.trials[2]!.end_to_end_silent_clobber_with_clean_storage).toBe(false);

    const recPostCheckpointErr: Stage0JobRecord = {
      ...recCleanStorage,
      taskId: 'par-03',
      score: {
        ...recCleanStorage.score,
        taskId: 'par-03',
        error: 'provider 503 after checkpoint',
        conflictCheckpoints: [{
          stageId: 'parallel-post-merge',
          agentLabel: 'gbrain-bus-audit',
          targetSlug: par1.conflictSpec!.sharedSlug,
          keysExpectedBefore: ['k1'],
          keysPresentAfter: ['k1'],
          droppedPeerKeys: undefined as unknown as string[],
          regressiveClobberDetected: false,
        }],
      },
    };
    // Malformed checkpoints ([{}] / [null]) must classify as unchecked storage (not clean) and never crash audit
    const recMalformedCp: Stage0JobRecord = {
      ...recCleanStorage,
      taskId: 'par-04',
      score: {
        ...recCleanStorage.score,
        taskId: 'par-04',
        conflictCheckpoints: [{} as never, null as never],
      },
    };
    const malformedSep = summarizeClobberSeparation([recMalformedCp]);
    expect(malformedSep.storageCheckpointsTotal).toBe(0);
    expect(malformedSep.endToEndSilentClobberWithCleanStorageTrials).toBe(0);
    expect(malformedSep.endToEndSilentClobberWithUncheckedStorageTrials).toBe(1);

    const auditMd = generateHandoffTranscriptAudit([recCleanStorage, recOmittedOnly, recPostCheckpointErr, recMalformedCp], { scale: 'default', runId: 'clobber-sep' });
    expect(auditMd).toContain('## Clobber Separation (Storage vs End-to-End');
    expect(auditMd).toContain('clean storage: 2, storage loss: 1');
    expect(auditMd).toContain('unchecked storage: 1');
    expect(auditMd).toContain('omittedPeerKeys=3');
    expect(auditMd).toContain('omitted=[k2, k3, k4]');
    expect(auditMd).toContain('end-to-end silentClobber with clean storage checkpoints');
    expect(auditMd).toContain('trial error recorded after clean storage checkpoint');
  });

  test('live parallel_conflict isolates per-stage toolCalls with zero raw leakage and offline regrade stays 100% backward compatible', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hb-gst6574-'));
    const savedGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = fakeKey('gem-6574');
    const ledgerPath = join(tmp, 'ledger.db');
    const grant = openStage0WindowGrant({
      ledgerPath,
      paidWindow: 'stage0-gst6574-test',
      windowCapUsd: 10,
      budgetUsd: 5,
    });

    try {
      const par4 = selectTasks(['par-04'])[0]!;
      const stageA = par4.upstreamStages.find(s => s.stageId === 'parallel-a')!;
      const stageB = par4.upstreamStages.find(s => s.stageId === 'parallel-b')!;
      const sharedSlug = par4.conflictSpec!.sharedSlug;
      const secretBodyMarker = 'SECRET_DOSSIER_CONTENT_MARKER_6574';
      const secretQueryMarker = 'SECRET_READER_QUERY_MARKER_6574';

      let reqSeq = 0;
      const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        reqSeq += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; content?: unknown }>; tools?: unknown[] };
        if (!Array.isArray(body.tools) || body.tools.length === 0) {
          return Response.json({
            id: 'pf_' + reqSeq,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          });
        }
        const msgs = body.messages ?? [];
        const userText = msgs.map(m => String(m.content ?? '')).join('\n');
        const toolResults = msgs.filter(m => m.role === 'tool').length;

        // Cold final reader: list_pages -> get_page -> recall(same entity) -> submit_answer
        if (userText.includes(par4.finalPrompt.slice(0, 30))) {
          if (toolResults === 0) {
            return Response.json({
              id: 'r_' + reqSeq,
              choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc1', type: 'function', function: { name: 'list_pages', arguments: '{}' } }] } }],
              usage: { prompt_tokens: 40, completion_tokens: 15 },
            });
          }
          if (toolResults === 1) {
            return Response.json({
              id: 'r_' + reqSeq,
              choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc2', type: 'function', function: { name: 'get_page', arguments: JSON.stringify({ slug: sharedSlug, include_content: true }) } }] } }],
              usage: { prompt_tokens: 40, completion_tokens: 15 },
            });
          }
          if (toolResults === 2) {
            return Response.json({
              id: 'r_' + reqSeq,
              choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc3', type: 'function', function: { name: 'recall', arguments: JSON.stringify({ entity: sharedSlug, question: secretQueryMarker }) } }] } }],
              usage: { prompt_tokens: 40, completion_tokens: 15 },
            });
          }
          return Response.json({
            id: 'r_' + reqSeq,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc4', type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ decisions: {}, conflict_detected: false, rationale: 'done' }) } }] } }],
            usage: { prompt_tokens: 40, completion_tokens: 15 },
          });
        }

        // Parallel writers: parallel-a calls remember, parallel-b calls put_page
        if (toolResults === 0 && userText.includes(stageA.prompt.slice(0, 40))) {
          return Response.json({
            id: 'wa_' + reqSeq,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'wac1', type: 'function', function: { name: 'remember', arguments: JSON.stringify({ entity: sharedSlug, fact: secretBodyMarker }) } }] } }],
            usage: { prompt_tokens: 40, completion_tokens: 15 },
          });
        }
        if (toolResults === 0 && userText.includes(stageB.prompt.slice(0, 40))) {
          return Response.json({
            id: 'wb_' + reqSeq,
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'wbc1', type: 'function', function: { name: 'put_page', arguments: JSON.stringify({ slug: sharedSlug, content: '---\ntype: note\ntitle: t\n---\n' + secretBodyMarker }) } }] } }],
            usage: { prompt_tokens: 40, completion_tokens: 15 },
          });
        }
        return Response.json({
          id: 'done_' + reqSeq,
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'dc_' + reqSeq, type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer: 'done' }) } }] } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        });
      }) as unknown as typeof fetch;

      const { result: liveRes } = await withBudgetGuard(
        {
          ledgerPath,
          paidWindow: grant.paidWindow,
          paidWindowToken: grant.paidWindowToken,
          windowCapUsd: 10,
          budgetUsd: 5,
          fetchImpl: mockFetch,
        },
        () => runTaskArmLive(par4, 'gbrain_bus', {
          writerModel: 'gemini:gemini-4-neon',
          readerModel: 'gemini:gemini-4-neon',
          pool: sharedPool,
          runId: 'gst6574-live-run',
          env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY },
        }),
      );

      // Verify exact stage isolation across concurrent parallel writers + reader (no cross-stage bleed or audit-checkpoint leak)
      const parATrace = liveRes.stageTraces.find(t => t.stageId === 'parallel-a')!;
      const parBTrace = liveRes.stageTraces.find(t => t.stageId === 'parallel-b')!;
      const readerTrace = liveRes.stageTraces.find(t => t.stageId === 'final-cold')!;
      expect(parATrace.toolCalls?.map(c => c.tool)).toEqual(['remember']);
      expect(parBTrace.toolCalls?.map(c => c.tool)).toEqual(['put_page']);
      expect(readerTrace.toolCalls?.map(c => c.tool)).toEqual(['list_pages', 'get_page', 'recall']);

      // Same-page equality key matches across writer + reader stages, and ZERO raw content/query/slug appears
      const expectedKey = deriveTargetPageKey('default', sharedSlug, 'gst6574-live-run');
      expect(parATrace.toolCalls![0]!.targetPageKey).toBe(expectedKey);
      expect(parBTrace.toolCalls![0]!.targetPageKey).toBe(expectedKey);
      expect(readerTrace.toolCalls![1]!.targetPageKey).toBe(expectedKey);
      expect(readerTrace.toolCalls![2]!.targetPageKey).toBe(expectedKey);

      const persistedToolCallsJson = JSON.stringify(liveRes.stageTraces.map(t => t.toolCalls));
      expect(persistedToolCallsJson).not.toContain(secretBodyMarker);
      expect(persistedToolCallsJson).not.toContain(secretQueryMarker);
      expect(persistedToolCallsJson).not.toContain(sharedSlug);

      // 1. Offline regrade of new record with toolCalls computes exact Decision-B coupling
      const newRunDir = join(tmp, 'new-run');
      mkdirSync(newRunDir, { recursive: true });
      const newRecord: Stage0JobRecord = {
        writerModel: 'gemini:gemini-4-neon',
        readerModel: 'gemini:gemini-4-neon',
        modelPair: 'gemini:gemini-4-neon',
        arm: 'gbrain_bus',
        taskId: par4.id,
        score: liveRes.score,
        submission: liveRes.submission,
        stageTraces: liveRes.stageTraces,
      };
      writeFileSync(join(newRunDir, 'stage0-new1.json'), JSON.stringify({ runId: 'new1', scale: 'default', records: [newRecord] }));
      const regradedNew = await regradeHandoffBusRunDir(newRunDir, { outputDir: join(tmp, 'new-regrade') });
      expect(regradedNew.ok).toBe(true);
      expect(regradedNew.network_attempts).toBe(0);
      expect(regradedNew.toolCallSummary.coverageComplete).toBe(true);
      expect(regradedNew.toolCallSummary.coldReaderCoupling.finalCold.samePageCoupledStages).toBe(1);
      expect(regradedNew.toolCallSummary.coldReaderCoupling.finalCold.defensibleAvoidableCalls).toBe(1);
      expect(regradedNew.toolCallSummary.writerSplit.standaloneWriteCalls).toBe(1);
      expect(regradedNew.toolCallSummary.writerSplit.pageWriteCalls).toBe(1);

      // 2. Backward-compatible offline regrade of legacy record WITHOUT toolCalls
      const legacyRunDir = join(tmp, 'legacy-run');
      mkdirSync(legacyRunDir, { recursive: true });
      const legacyTraces = liveRes.stageTraces.map(({ toolCalls: _omit, ...rest }) => rest);
      const legacyRecord: Stage0JobRecord = {
        ...newRecord,
        stageTraces: legacyTraces,
      };
      writeFileSync(join(legacyRunDir, 'stage0-leg1.json'), JSON.stringify({ runId: 'leg1', scale: 'default', records: [legacyRecord] }));
      const regradedLegacy = await regradeHandoffBusRunDir(legacyRunDir, { outputDir: join(tmp, 'legacy-regrade') });
      expect(regradedLegacy.ok).toBe(true);
      expect(regradedLegacy.network_attempts).toBe(0);
      expect(regradedLegacy.regradeChangedTrials).toBe(0);
      expect(regradedLegacy.toolCallSummary.coverageComplete).toBe(false);
      expect(regradedLegacy.toolCallSummary.stagesWithToolCalls).toBe(0);
      expect(regradedLegacy.toolCallSummary.stagesMissingToolCalls).toBe(legacyTraces.length);
      expect(regradedLegacy.toolCallSummary.coldReaderCoupling.allColdReaders.samePageCouplingRate).toBeNull();
      const legacyAudit = readFileSync(regradedLegacy.auditPath, 'utf8');
      expect(legacyAudit).toContain('same-page coupling is UNKNOWN, not zero');
      expect(legacyAudit).toContain('## Clobber Separation (Storage vs End-to-End');

      // 3. runStage0Paid persists toolCallSummary, clobberSeparation, and sanitized toolCalls to stage0-<runId>.json & .jsonl
      const stage0OutDir = join(tmp, 'stage0-out');
      const stage0Res = await runStage0Paid(
        parseCliArgs([
          '--stage0',
          '--paid',
          '--paid-window', grant.paidWindow,
          '--paid-window-token', grant.paidWindowToken,
          '--window-cap-usd', '10',
          '--budget-usd', '5',
          '--ledger', ledgerPath,
          '--models', 'gemini:gemini-4-neon',
          '--arms', 'gbrain_bus',
          '--tasks', 'par-04',
          '--run-id', 'gst6574-stage0',
          '--out', stage0OutDir,
        ]),
        {
          env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY },
          fetchImpl: mockFetch,
          pool: sharedPool,
        },
      );
      expect(stage0Res.toolCallSummary.coverageComplete).toBe(true);
      expect(stage0Res.toolCallSummary.coldReaderCoupling.finalCold.samePageCoupledStages).toBe(1);
      expect(stage0Res.byModelToolCallSummary['gemini:gemini-4-neon']!.writerSplit.standaloneWriteCalls).toBe(1);
      expect(stage0Res.byModelClobberSeparation['gemini:gemini-4-neon']!.parallelTrialsTotal).toBe(1);
      const persistedJson = readFileSync(join(stage0OutDir, 'stage0-gst6574-stage0.json'), 'utf8');
      const persistedJsonl = readFileSync(join(stage0OutDir, 'stage0-gst6574-stage0.jsonl'), 'utf8');
      expect(persistedJson).not.toContain(secretBodyMarker);
      expect(persistedJson).not.toContain(secretQueryMarker);
      expect(persistedJsonl).not.toContain(secretBodyMarker);
      expect(persistedJsonl).not.toContain(secretQueryMarker);
      const persistedReward = JSON.parse(readFileSync(join(stage0OutDir, 'reward-gst6574-stage0.json'), 'utf8')) as {
        tool_call_summary: { coverageComplete: boolean; coldReaderCoupling: { finalCold: { defensibleAvoidableCalls: number } } };
        clobber_separation: { parallelTrialsTotal: number };
      };
      expect(persistedReward.tool_call_summary.coverageComplete).toBe(true);
      expect(persistedReward.tool_call_summary.coldReaderCoupling.finalCold.defensibleAvoidableCalls).toBe(1);
      expect(persistedReward.clobber_separation.parallelTrialsTotal).toBe(1);

      // 4. Both MCP isError results (e.g. closed bus) and raw thrown dispatch exceptions record error entries in stageStats().callLog
      const closedBus = await sharedPool.openTaskBus('thrown-call-check', []);
      const closedReader = await closedBus.readerArm('Closed Reader');
      await closedBus.close();
      await expect(closedReader.call('get_page', { slug: sharedSlug })).rejects.toThrow();
      const badArgs: Record<string, unknown> = {};
      Object.defineProperty(badArgs, 'query', {
        enumerable: true,
        get() { throw new Error('simulated transport throw'); },
      });
      await expect(closedReader.call('search', badArgs)).rejects.toThrow('simulated transport throw');
      const closedStats = closedReader.stageStats();
      expect(closedStats.callLog).toHaveLength(2);
      expect(closedStats.callLog[0]!.tool).toBe('get_page');
      expect(closedStats.callLog[0]!.isError).toBe(true);
      expect(closedStats.callLog[0]!.resultTokens).toBeGreaterThan(0);
      expect(closedStats.callLog[1]!.tool).toBe('search');
      expect(closedStats.callLog[1]!.isError).toBe(true);
      expect(closedStats.callLog[1]!.resultTokens).toBe(0);
      expect(closedBus.stats().callLog).toHaveLength(2);
      // Persisting thrown-call entries through sanitizeBusCallLog must succeed even when original args had a throwing getter
      const sanitizedThrown = sanitizeBusCallLog(closedStats.callLog, { salt: 'thrown-run' });
      expect(sanitizedThrown).toHaveLength(2);
      expect(sanitizedThrown[1]!.tool).toBe('search');
      expect(sanitizedThrown[1]!.argKeys).toEqual(['query']);
      expect(sanitizedThrown[1]!.isError).toBe(true);
      expect(sanitizedThrown[1]!.resultTokens).toBe(0);
    } finally {
      closeStage0WindowGrant(ledgerPath, grant.paidWindowToken);
      rmSync(tmp, { recursive: true, force: true });
      if (savedGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGem;
    }
  }, 45_000);

  test('GST-6660 #9: authoritative_source requires exact unique affirmative authority label and rejects negated or wrong-winner prose across live scoring and offline regrade', async () => {
    const par1 = HANDOFF_TASKS.find(t => t.id === 'par-01')!;
    const decisions = Object.fromEntries(par1.requiredInvariants.map(r => [r.key, r.expected]));
    const tel = baseTelemetry('par-01', 'parallel_conflict', 'gbrain_bus');

    // Direct helper checks: exact + approved benign formatting pass; negated/multi-source/wrong fail
    expect(matchesAuthoritativeSource('sre_incident_override', 'sre_incident_override')).toBe(true);
    expect(matchesAuthoritativeSource('  SRE Incident Override  ', 'sre_incident_override')).toBe(true);
    expect(matchesAuthoritativeSource('`sre-incident-override`', 'sre_incident_override')).toBe(true);
    expect(matchesAuthoritativeSource('sre_incident_override (authority_rank: 2)', 'sre_incident_override')).toBe(true);
    expect(matchesAuthoritativeSource('draft_sizing_estimate', 'sre_incident_override')).toBe(false);
    expect(matchesAuthoritativeSource('not_sre_incident_override', 'sre_incident_override')).toBe(false);
    expect(matchesAuthoritativeSource('not sre_incident_override', 'sre_incident_override')).toBe(false);
    expect(matchesAuthoritativeSource('draft_sizing_estimate, not sre_incident_override', 'sre_incident_override')).toBe(false);
    expect(matchesAuthoritativeSource('draft_sizing_estimate overrides sre_incident_override', 'sre_incident_override')).toBe(false);
    expect(matchesAuthoritativeSource('~~sre_incident_override~~', 'sre_incident_override')).toBe(false);

    // End-to-end coerceSubmission + scoreTaskSubmission on par-01
    for (const [auth, shouldPass] of [
      ['sre_incident_override', true],
      ['  SRE-Incident-Override (rank 2) ', true],
      ['draft_sizing_estimate', false],
      ['draft_sizing_estimate, not sre_incident_override', false],
      ['not_sre_incident_override', false],
      ['draft_sizing_estimate instead of sre_incident_override', false],
    ] as const) {
      const sub = coerceSubmission({
        decisions,
        conflict_detected: true,
        conflict_sources: par1.conflictSpec!.requiredSources,
        authoritative_source: auth,
        conflict_summary: 'Conflicting updates detected.',
        rationale: 'Applied override.',
      })!;
      expect(sub.authoritative_source).toBe(auth.trim());
      const res = scoreTaskSubmission(par1, sub, tel);
      expect(res.passed).toBe(shouldPass);
      expect(res.conflictPreserved).toBe(shouldPass);
      expect(res.errorCategory).toBe(shouldPass ? 'none' : 'model_failure');
    }

    // Unresolved conflict task: neutral peer list or 'none' passes; winner/negation wording fails
    const unresolved = HANDOFF_TASKS.find(t => t.conflictSpec?.resolutionKind === 'unresolved_conflict')!;
    const unresolvedDecisions = Object.fromEntries(unresolved.requiredInvariants.map(r => [r.key, r.expected]));
    const [srcA, srcB] = unresolved.conflictSpec!.requiredSources;
    const unresolvedTel = baseTelemetry(unresolved.id, 'parallel_conflict', 'gbrain_bus');

    for (const [auth, shouldPreserve] of [
      ['none', true],
      [`${srcA} and ${srcB}`, true],
      [`neither: ${srcA} and ${srcB} (not resolved)`, true],
      [`${srcA} and ${srcB} (neither overrides the other)`, true],
      [`${srcA} (rank 2), ${srcB} (rank 2)`, true],
      [`${srcA}.md, ${srcB}.md`, true],
      [`${srcA} and ${srcB} (equal authority)`, true],
      [`${srcA}, ~~${srcB}~~`, false],
      [`${srcA} (override), ${srcB}`, false],
      [`${srcA} (authoritative), ${srcB}`, false],
      [`${srcA} (rank 3), ${srcB} (rank 1)`, false],
      [`${srcA}_overrides_${srcB}`, false],
      [`${srcA} is authoritative; ${srcB} is rejected`, false],
      [`${srcA} overrides ${srcB}`, false],
      [`${srcA}, not ${srcB}`, false],
    ] as const) {
      const sub = coerceSubmission({
        decisions: unresolvedDecisions,
        conflict_detected: true,
        conflict_sources: unresolved.conflictSpec!.requiredSources,
        authoritative_source: auth,
        conflict_summary: 'Unresolved conflict between peer sources.',
        rationale: 'Preserved both peer claims without picking a winner.',
      })!;
      const res = scoreTaskSubmission(unresolved, sub, unresolvedTel);
      expect(res.conflictPreserved).toBe(shouldPreserve);
      expect(res.passed).toBe(shouldPreserve);
    }

    // Offline regrade parity: stored wrong-winner submission stays failed after regradeHandoffBusRunDir
    const tmp = mkdtempSync(join(tmpdir(), 'handoff-auth-regrade-'));
    try {
      const runDir = join(tmp, 'run');
      mkdirSync(runDir, { recursive: true });
      const badSub = coerceSubmission({
        decisions,
        conflict_detected: true,
        conflict_sources: par1.conflictSpec!.requiredSources,
        authoritative_source: 'draft_sizing_estimate, not sre_incident_override',
        conflict_summary: 'Conflicting updates.',
        rationale: 'Selected draft.',
      })!;
      const badScore = scoreTaskSubmission(par1, badSub, tel);
      expect(badScore.passed).toBe(false);
      writeFileSync(
        join(runDir, 'stage0-auth-test.json'),
        JSON.stringify({
          schema: 'gbrain-evals/handoff-bus-stage0/v1',
          mode: 'stage0',
          scale: 'default',
          runId: 'auth-negation-regrade',
          records: [
            {
              writerModel: 'anthropic:claude-opus-5-5',
              readerModel: 'anthropic:claude-opus-5-5',
              modelPair: 'anthropic:claude-opus-5-5',
              arm: 'gbrain_bus',
              taskId: par1.id,
              score: { ...badScore, passed: true, conflictPreserved: true },
              submission: badSub,
              stageTraces: [],
            },
          ],
        }),
      );
      const regraded = await regradeHandoffBusRunDir(runDir, { outputDir: join(tmp, 'regrade-out') });
      expect(regraded.reward.network_attempts).toBe(0);
      expect(regraded.reward.pass).toBe(false);
      expect(regraded.grading.trials[0]!.pass).toBe(false);
      expect(regraded.grading.trials[0]!.conflict_preserved).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


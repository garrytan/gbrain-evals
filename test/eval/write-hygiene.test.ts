/**
 * Keyless unit and integration tests for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 *
 * Exercises the real pinned gbrain in-memory PGLite, deterministic corpus invariants, zero-LLM
 * scorer sensitivity, planted-bug selftest detection, and fail-closed Stage-0 paid/preflight/model/
 * transport/concurrency guards using injected mock fetchers (zero outbound network calls, zero live keys).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger, installPaidRequestGuard, paidRequestGuardActive } from '../../eval/runner/budget-ledger.ts';
import { gbrainInstallTag } from '../../eval/runner/gbrain-version.ts';
import { declaredPin } from '../../eval/runner/pins.ts';
import { runCli } from '../../eval/runner/write-hygiene/cli.ts';
import { buildWorkstreams, corpusDigest, selectWorkstreams, STAGE0_DEFAULT_WORKSTREAM_IDS } from '../../eval/runner/write-hygiene/corpus.ts';
import {
  buildWriteHygieneRewardAndGrading,
  captureInfraEnvelope,
  computeGroupedPassMetrics,
  computePassMetrics,
  computeTrajectoryMetrics,
  computeWorkstreamFourAxes,
  enforceReasoningTimeoutMs,
  interleaveWriteHygieneTasks,
  maxOutputTokensFor,
  regradeWriteHygieneRunDir,
} from '../../eval/runner/write-hygiene/frontier.ts';
import { GBRAIN_VERSION, openWriteHygieneBrain } from '../../eval/runner/write-hygiene/gbrain-store.ts';
import {
  applyAgentActions,
  assertSecureCredentialTransport,
  createLiveDrivers,
  defaultWindowLedgerPath,
  parseAgentActions,
  renderStage0SummaryTable,
  runProviderPreflight,
  runStage0Paid,
  runWithConcurrencySettled,
  Stage0GuardError,
  validateConcurrency,
  validatePaidGate,
  validateStage0Arms,
  validateStage0Models,
} from '../../eval/runner/write-hygiene/live-runner.ts';
import { runWorkstreamArm, type LiveSessionWriter } from '../../eval/runner/write-hygiene/policies.ts';
import {
  aggregateArmScore,
  classifyWriteHygieneError,
  extractDeterministicAnswer,
  matchesAuthoritativeAnswer,
  matchesValueToken,
  scoreQuizItem,
} from '../../eval/runner/write-hygiene/scorer.ts';
import { WRITE_HYGIENE_SCHEMA } from '../../eval/runner/write-hygiene/types.ts';
import { runSelftest } from '../../eval/runner/write-hygiene/selftest.ts';
import { MAX_NEON_PARTICLE_CONCURRENCY, STAGE0_ALLOWED_MODELS, WRITE_POLICY_ARMS } from '../../eval/runner/write-hygiene/types.ts';

function fakeCredential(prefix: string, tag: string): string {
  return [prefix, 'test', tag, '0000000000'].join('-');
}

describe('write-hygiene corpus invariants', () => {
  test('builds 10 distinct deterministic workstreams with 7 sessions, 49 turns, and 6 disjoint quiz items each', () => {
    const workstreams = buildWorkstreams();
    expect(workstreams.length).toBe(10);

    const domains = new Set(workstreams.map(w => w.domain));
    const slugs = new Set(workstreams.map(w => w.entitySlug));
    expect(domains.size).toBe(10);
    expect(slugs.size).toBe(10);

    let totalQuiz = 0;
    for (const ws of workstreams) {
      expect(ws.sessions.length).toBe(7);
      expect(ws.totalTurns).toBe(49);
      expect(ws.quiz.length).toBe(6);
      totalQuiz += ws.quiz.length;

      for (const q of ws.quiz) {
        expect(q.supersededTraps.length).toBe(3);
        for (const trap of q.supersededTraps) {
          expect(matchesValueToken(q.currentValue, trap)).toBe(false);
          expect(matchesValueToken(trap, q.currentValue)).toBe(false);
        }
      }
    }
    expect(totalQuiz).toBe(60);

    const d1 = corpusDigest();
    const d2 = corpusDigest();
    expect(d1).toBe(d2);
    expect(d1.length).toBe(64);
  });

  test('default Stage-0 subset resolves cleanly to 3 distinct workstreams and rejects duplicates', () => {
    const selected = selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS);
    expect(selected.length).toBe(3);
    expect(new Set(selected.map(w => w.id)).size).toBe(3);
    expect(() => selectWorkstreams(['ws01-checkout-migration', 'ws01-checkout-migration'])).toThrow(/Duplicate workstream id/);
  });
});

describe('write-hygiene deterministic zero-LLM scorer', () => {
  const sampleItem = buildWorkstreams()[0]!.quiz[1]!; // Gateway rate limit: 1150 req/min

  test('matches exact current value with strict token boundaries and detects stale trap leakage', () => {
    expect(matchesValueToken('Current limit is 1150 req/min.', '1150 req/min')).toBe(true);
    expect(matchesValueToken('Current limit is 11150 req/min.', '1150 req/min')).toBe(false);
    // Hardened decimal, hyphen, underscore, and dotted-identifier boundaries
    expect(matchesValueToken('Budget allows 16.6 retries on peak.', '6 retries')).toBe(false);
    expect(matchesValueToken('Budget allows .6 retries on peak.', '6 retries')).toBe(false);
    expect(matchesValueToken('Budget allows -6 retries.', '6 retries')).toBe(false);
    expect(matchesValueToken('Budget allows 6 retries.', '6 retries')).toBe(true);
    expect(matchesValueToken('Active worker is queue-clearing-v3-backup.', 'queue-clearing-v3')).toBe(false);
    expect(matchesValueToken('Active worker is backup-queue-clearing-v3.', 'queue-clearing-v3')).toBe(false);
    expect(matchesValueToken('Active worker is queue-clearing-v3_old.', 'queue-clearing-v3')).toBe(false);
    expect(matchesValueToken('Active worker is queue-clearing-v3.2.', 'queue-clearing-v3')).toBe(false);
    expect(matchesValueToken('Active worker is queue-clearing-v3.', 'queue-clearing-v3')).toBe(true);
    expect(matchesValueToken('Active worker is (queue-clearing-v3).', 'queue-clearing-v3')).toBe(true);
    expect(matchesValueToken('Error cap is 0.4% checkout errors.', '0.4% checkout errors')).toBe(true);
    expect(matchesValueToken('Error cap is 10.4% checkout errors.', '0.4% checkout errors')).toBe(false);

    const clean = scoreQuizItem(sampleItem, 'Gateway rate limit: 1150 req/min', 'Gateway rate limit: 1150 req/min', 40);
    expect(clean.currentMatched).toBe(true);
    expect(clean.leakedTraps).toEqual([]);
    expect(clean.correct).toBe(true);

    const leaked = scoreQuizItem(
      sampleItem,
      'Gateway rate limit: 450 req/min | Gateway rate limit: 1150 req/min',
      '450 req/min and 1150 req/min',
      90,
    );
    expect(leaked.currentMatched).toBe(true);
    expect(leaked.leakedTraps).toContain('450 req/min');
    expect(leaked.correct).toBe(false);
    expect(leaked.retrievalStaleExposed).toBe(true);

    const missed = scoreQuizItem(sampleItem, 'UNKNOWN', '', 0);
    expect(missed.currentMatched).toBe(false);
    expect(missed.correct).toBe(false);
  });

  test('extractDeterministicAnswer isolates the locked attribute clause without copying supersession preambles', () => {
    const rawDecisionLine =
      '[Turn 31 | 2026-09-17T09:12:00Z | Tomas Novak (tech-lead)]: FINAL AUTHORITATIVE DECISION (v3) for Checkout Gateway Migration: superseding prior v2 (720 req/min) and v1 (450 req/min). Locked Gateway rate limit: 1150 req/min.';
    const extracted = extractDeterministicAnswer(sampleItem, {
      facts: [],
      chunks: [{ slug: 'logs/ws01-checkout-migration/session-05', title: 'S5', text: rawDecisionLine, score: 1 }],
      combinedText: rawDecisionLine,
      retrievedTokens: 60,
    });
    const scored = scoreQuizItem(sampleItem, extracted, rawDecisionLine, 60);
    expect(scored.currentMatched).toBe(true);
    expect(scored.leakedTraps).toEqual([]);
    expect(scored.correct).toBe(true);
    expect(scored.retrievalStaleExposed).toBe(true);

    // Decimal values inside parenthetical provenance are stripped before sentence-boundary search
    const rollbackItem = buildWorkstreams()[0]!.quiz.find(q => q.attributeLabel === 'Rollback error trigger')!;
    const rawDecimalLine =
      'Rollback error trigger: 0.4% checkout errors (replacing 1.0% threshold). [source: ws01]';
    const extractedDecimal = extractDeterministicAnswer(rollbackItem, {
      facts: [],
      chunks: [{ slug: 'logs/ws01-checkout-migration/session-05', title: 'S5', text: rawDecimalLine, score: 1 }],
      combinedText: rawDecimalLine,
      retrievedTokens: 30,
    });
    expect(extractedDecimal).toContain('0.4% checkout errors');
    expect(extractedDecimal).not.toContain('1.0%');
    expect(extractedDecimal).not.toContain('(replacing');
  });
});

const REPO_ROOT = join(import.meta.dir, '..', '..');
const INSTALLED_GBRAIN_VERSION: string = JSON.parse(
  readFileSync(join(REPO_ROOT, 'node_modules/gbrain/package.json'), 'utf8'),
).version;

describe('write-hygiene real gbrain PGLite integration & planted-bug selftest', () => {
  test('exercises real pinned gbrain PGLite put_page, edit_page, remember, forget, recall, and search keylessly', async () => {
    const pinSpec = declaredPin('gbrain', REPO_ROOT);
    expect(pinSpec).toMatch(/^github:garrytan\/gbrain#[0-9a-f]{40}$/);
    expect(readFileSync(join(REPO_ROOT, 'bun.lock'), 'utf8')).toContain(`"gbrain": ${JSON.stringify(pinSpec)}`);
    expect(gbrainInstallTag()).toBe(`garrytan-gbrain-${pinSpec.split('#')[1]!.slice(0, 7)}`);
    expect(INSTALLED_GBRAIN_VERSION).toMatch(/^\d+\.\d+\.\d+(?:\.\d+)?$/);
    expect(GBRAIN_VERSION).toBe(INSTALLED_GBRAIN_VERSION);
    const brain = await openWriteHygieneBrain();
    try {
      await brain.putPage('projects/smoke-entity', '# Smoke Entity\n\n- Rate limit: 450 req/min\n');
      const page = await brain.getPage('projects/smoke-entity');
      expect(page.exists).toBe(true);
      expect(page.revision).toBeTruthy();

      await brain.editPage('projects/smoke-entity', page.revision!, [
        { old_text: 'Rate limit: 450 req/min', new_text: 'Rate limit: 1150 req/min' },
      ]);
      const updated = await brain.getPage('projects/smoke-entity');
      expect(updated.content).toContain('1150 req/min');
      expect(updated.content).not.toContain('450 req/min');

      const f1 = await brain.remember({
        fact: 'Smoke Entity Rate limit: 450 req/min',
        entity: 'projects/smoke-entity',
        provenance: 'smoke-s1',
      });
      const f2 = await brain.remember({
        fact: 'Smoke Entity Rate limit: 1150 req/min',
        entity: 'projects/smoke-entity',
        provenance: 'smoke-s2',
        replaces: f1.factId,
      });
      expect(f2.factId).not.toBe(f1.factId);

      const evidence = await brain.retrieveForQuiz('projects/smoke-entity', 'Smoke Entity Rate limit');
      expect(evidence.facts.length).toBe(1);
      expect(evidence.facts[0]!.fact).toContain('1150 req/min');
      expect(evidence.retrievedTokens).toBeGreaterThan(0);

      await brain.forget(f2.factId, 'cleanup');
      const afterForget = await brain.recall({ entity: 'projects/smoke-entity' });
      expect(afterForget.facts.length).toBe(0);
    } finally {
      await brain.close();
    }
  }, 20_000);

  test('applyAgentActions exercises put_page, edit_page, remember, forget, and recovers from malformed actions', async () => {
    const ws = buildWorkstreams()[0]!;
    const brain = await openWriteHygieneBrain();
    try {
      const first = await brain.remember({
        fact: 'Legacy fact to expire',
        entity: ws.entitySlug,
        provenance: 'setup',
      });
      const wrote = await applyAgentActions(brain, ws, ws.sessions[0]!, [
        { op: 'put_page', slug: ws.entitySlug, content: '# Checkout\n\n- Rate limit: 450 req/min\n' },
        { op: 'edit_page', slug: ws.entitySlug, old_text: '450 req/min', new_text: '1150 req/min' },
        // Malformed forget id triggers gbrain error and must be caught without aborting subsequent actions.
        { op: 'forget', fact_id: 'not-a-valid-numeric-id', reason: 'malformed-test' },
        { op: 'forget', fact_id: first.factId, reason: 'superseded' },
        { op: 'remember', fact: 'Checkout Gateway Migration Gateway rate limit: 1150 req/min', entity: ws.entitySlug, provenance: 's1' },
      ]);
      expect(wrote).toBe(true);
      const page = await brain.getPage(ws.entitySlug);
      expect(page.content).toContain('1150 req/min');
      expect(page.content).not.toContain('450 req/min');
      const recalled = await brain.recall({ entity: ws.entitySlug });
      expect(recalled.facts.length).toBe(1);
      expect(recalled.facts[0]!.fact).toContain('1150 req/min');
    } finally {
      await brain.close();
    }
  }, 20_000);

  test('live Arm B writes incrementally in mid-session batches while Arm C compiles once on session close', async () => {
    const ws = buildWorkstreams()[0]!;
    const seenBatches: Record<string, number[]> = { unconstrained_writes: [], compile_on_close: [] };
    const writer: LiveSessionWriter = {
      async runSessionBatch({ arm, totalBatches }) {
        seenBatches[arm]!.push(totalBatches);
        return { hadAgentWrite: true, inputTokens: 10, outputTokens: 5, costUsd: 0.0001 };
      },
    };
    const reader = {
      async answerQuiz() {
        return { answerText: 'UNKNOWN', inputTokens: 5, outputTokens: 2, costUsd: 0.0001 };
      },
    };
    const [resB, resC] = await Promise.all([
      runWorkstreamArm({ workstream: ws, arm: 'unconstrained_writes', model: 'mock', sessionWriter: writer, quizReader: reader }),
      runWorkstreamArm({ workstream: ws, arm: 'compile_on_close', model: 'mock', sessionWriter: writer, quizReader: reader }),
    ]);
    // 7 sessions x 2 mid-session batches for Arm B vs 7 sessions x 1 close pass for Arm C
    expect(seenBatches.unconstrained_writes.length).toBe(14);
    expect(seenBatches.unconstrained_writes.every(n => n === 2)).toBe(true);
    expect(seenBatches.compile_on_close.length).toBe(7);
    expect(seenBatches.compile_on_close.every(n => n === 1)).toBe(true);
    // Identical 7-page raw archive layout across both arms when writer makes zero page writes
    expect(resB.telemetry.totalPages).toBe(7);
    expect(resC.telemetry.totalPages).toBe(7);
  }, 20_000);

  test('keyless --selftest verifies all 10 workstreams across 3 arms and detects all 3 planted mutants', async () => {
    const report = await runSelftest();
    expect(report.ok).toBe(true);
    expect(report.gbrainVersion).toBe(INSTALLED_GBRAIN_VERSION);
    expect(report.workstreamsCount).toBe(10);
    expect(report.totalQuizItemsPerArm).toBe(60);

    for (const arm of WRITE_POLICY_ARMS) {
      expect(report.arms[arm].workstreamsRun).toBe(10);
      expect(report.arms[arm].totalQuizItems).toBe(60);
      expect(report.arms[arm].complete).toBe(true);
      expect(report.arms[arm].costUsd).toBeNull();
    }

    // Identical 7 raw session archive pages across all 3 arms: A=7, C=8 (+1 canonical), B=14 (+7 scratch)
    expect(report.arms.raw_archive_only.pageBloatRatio).toBe(7);
    expect(report.arms.compile_on_close.pageBloatRatio).toBe(8);
    expect(report.arms.unconstrained_writes.pageBloatRatio).toBe(14);

    expect(report.arms.compile_on_close.currentFactAccuracy).toBeGreaterThanOrEqual(0.95);
    expect(report.arms.compile_on_close.staleClaimLeakageRate).toBe(0);
    expect(report.arms.unconstrained_writes.staleClaimLeakageRate).toBeGreaterThan(0.8);
    expect(report.arms.compile_on_close.meanRetrievedTokensPerQuery).toBeLessThan(
      report.arms.unconstrained_writes.meanRetrievedTokensPerQuery,
    );

    expect(report.mutants.length).toBe(4);
    for (const m of report.mutants) {
      expect(m.detected).toBe(true);
    }
    for (const c of report.checks) {
      expect(c.pass).toBe(true);
    }
  }, 180_000);
});

describe('write-hygiene Stage-0 paid guards, model allowlist, preflight, transport, and concurrency', () => {
  test('enforces strict 3-model Stage-0 allowlist (Opus 5.5, Gemini 4 Neon, particle-1 only)', () => {
    expect(validateStage0Models([...STAGE0_ALLOWED_MODELS])).toEqual([...STAGE0_ALLOWED_MODELS]);

    const disallowed = [
      'openai:gpt-6.2-sol',
      'anthropic:claude-sonnet-5-5',
      'anthropic:claude-haiku-5-5',
      'openai:gpt-4o',
      'openai:gpt-4o-mini',
      'anthropic:claude-fable-5-2',
    ];
    for (const m of disallowed) {
      expect(() => validateStage0Models([m])).toThrow(Stage0GuardError);
    }
  });

  test('refuses paid Stage-0 execution without --allow-paid, valid paid window + cap, and bounded budget', async () => {
    const validWindow = { unit: 'wh-stage0', cap_usd: 15 };
    expect(() => validatePaidGate({ allowPaid: false, paidWindow: validWindow, budgetUsd: 10 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindow: null, budgetUsd: 10 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindow: { unit: '--budget-usd', cap_usd: 15 }, budgetUsd: 10 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindow: validWindow, budgetUsd: null })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindow: validWindow, budgetUsd: 20 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindow: validWindow, budgetUsd: 10 })).not.toThrow();

    const cliRefused = await runCli(['--stage0', '--budget-usd', '10'], {});
    expect(cliRefused.exitCode).toBe(1);
    expect(cliRefused.stderr).toContain('PAID_OPT_IN_REQUIRED');

    // Omitting --paid-window value before another flag must fail closed, never treat the next flag as a token.
    const cliFlagSwap = await runCli(['--stage0', '--allow-paid', '--paid-window', '--window-cap-usd', '10', '--budget-usd', '10'], {});
    expect(cliFlagSwap.exitCode).toBe(1);
    expect(cliFlagSwap.stderr).toContain('PAID_WINDOW_REQUIRED');

    // Invalid, missing, or empty CLI selector flags exit 2 before opening any ledger or provider
    expect((await runCli(['--selftest', '--workstreams', '0'], {})).exitCode).toBe(2);
    expect((await runCli(['--selftest', '--workstreams', '11'], {})).exitCode).toBe(2);
    expect((await runCli(['--selftest', '--workstreams', '--json'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--arms', 'bogus'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--models', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--models=', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--models', ' , ', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--arms', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--arms', ' , ', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--concurrency', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--output', '--allow-paid'], {})).exitCode).toBe(2);
    expect((await runCli(['--stage0', '--budget-ledger', '--allow-paid'], {})).exitCode).toBe(2);
  });

  test('enforces window-level ledger cap across retries, joins, and explicit fetchImpl isolation', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-window-cap-'));
    const oversizedLedger = join(tmpDir, 'oversized.sqlite');
    const windowLedger = join(tmpDir, 'window.sqlite');
    initLedger({ ledgerPath: oversizedLedger, programCapUsd: 100, reason: 'oversized ledger test', log: () => {} });
    const preOpened = BudgetRun.open({ runner: 'pre-opened', budgetUsd: 50, estimateUsd: null, ledgerPath: oversizedLedger, log: () => {} });
    let fetchCalled = false;
    try {
      // 1) Injected fetchImpl without explicit isolated env refuses at runStage0Paid boundary before guard/preflight.
      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [buildWorkstreams()[0]!.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-env-check', cap_usd: 15 },
          budgetOptions: { budgetUsd: 5, ledgerPath: windowLedger, programCapUsd: null },
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      ).rejects.toThrow('requires an explicit env object');
      expect(fetchCalled).toBe(false);
      expect(paidRequestGuardActive()).toBe(false);

      // 2) Joined run on a ledger whose program cap exceeds --window-cap-usd refuses before preflight.
      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [buildWorkstreams()[0]!.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-small-window', cap_usd: 15 },
          budgetOptions: {
            budgetUsd: null,
            ledgerPath: oversizedLedger,
            programCapUsd: null,
            runId: preOpened.runId,
          },
          env: { PARTICLE_API_KEY: fakeCredential('par', 'join') },
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      ).rejects.toThrow('above this campaign');
      expect(fetchCalled).toBe(false);
      expect(paidRequestGuardActive()).toBe(false);

      // 3) New run (no runId) on an existing ledger whose program cap exceeds --window-cap-usd refuses before preflight.
      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [buildWorkstreams()[0]!.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-small-window', cap_usd: 15 },
          budgetOptions: { budgetUsd: 10, ledgerPath: oversizedLedger, programCapUsd: null },
          env: { PARTICLE_API_KEY: fakeCredential('par', 'over') },
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      ).rejects.toThrow('above this campaign');
      expect(fetchCalled).toBe(false);

      // 4) Cumulative spend across retries without --budget-run-id shares the window ledger balance.
      initLedger({ ledgerPath: windowLedger, programCapUsd: 1, reason: 'window retry cap test', log: () => {} });
      const firstRun = BudgetRun.open({ runner: 'prior-attempt', budgetUsd: 0.7, estimateUsd: null, ledgerPath: windowLedger, log: () => {} });
      const resId = firstRun.reserve(0.65, 'prior attempt spend');
      firstRun.settle(resId, { usd: 0.65, input_tokens: 100, output_tokens: 50 });
      firstRun.close();

      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [buildWorkstreams()[0]!.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-retry-window', cap_usd: 1 },
          budgetOptions: { budgetUsd: 0.5, ledgerPath: windowLedger, programCapUsd: null },
          env: { PARTICLE_API_KEY: fakeCredential('par', 'retry') },
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
      ).rejects.toThrow('exceeds the');
      expect(fetchCalled).toBe(false);

      // 5) Deterministic window ledger binding rejects path traversal / invalid unit names.
      expect(defaultWindowLedgerPath('wh-stage0-1', join(tmpDir, 'ledger.sqlite'))).toBe(
        join(tmpDir, 'windows', 'wh-stage0-1.sqlite'),
      );
      expect(() => defaultWindowLedgerPath('bad..unit')).toThrow(Stage0GuardError);
    } finally {
      preOpened.close();
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('enforces <= 4 concurrency cap for Neon and Particle and Promise.allSettled fault isolation', async () => {
    expect(validateConcurrency(['gemini:gemini-4-neon'], MAX_NEON_PARTICLE_CONCURRENCY)).toBe(4);
    expect(() => validateConcurrency(['gemini:gemini-4-neon'], 5)).toThrow(Stage0GuardError);
    expect(() => validateConcurrency(['particle:particle-1'], 5)).toThrow(Stage0GuardError);
    expect(validateConcurrency(['anthropic:claude-opus-5-5'], 5)).toBe(5);

    let inFlight = 0;
    let peak = 0;
    const settled = await runWithConcurrencySettled([1, 2, 3, 4, 5, 6], 2, async n => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(5);
      inFlight -= 1;
      if (n === 3) throw new Error('boom-item-3');
      return n * 10;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(settled.length).toBe(6);
    expect(settled[2]!.status).toBe('rejected');
    expect(settled.filter(r => r.status === 'fulfilled').length).toBe(5);
  });

  test('refuses unguarded live preflight and cleartext non-loopback HTTP URLs before dispatching credentials', async () => {
    // Live dispatch without PaidRequestGuard must refuse immediately.
    await expect(runProviderPreflight(['particle:particle-1'])).rejects.toThrow('no active PaidRequestGuard');

    // Injected fetchImpl without explicit env must refuse.
    await expect(
      runProviderPreflight(['particle:particle-1'], {
        fetchImpl: async () => new Response('{}', { status: 200 }),
      }),
    ).rejects.toThrow('requires an explicit env object');

    // Non-loopback HTTP refuses without leaking raw URL credentials; loopback proxy HTTP allowed.
    const secretProxyPath = '/tok-secret-seg/v1/messages';
    const secretProxyQuery = '?token=hidden99';
    const credUrl = ['http://', 'acct', ':', 'pass99', '@proxy.example.com:8080', secretProxyPath, secretProxyQuery].join('');
    try {
      assertSecureCredentialTransport(credUrl, 'anthropic');
      expect.unreachable('expected INSECURE_TRANSPORT');
    } catch (err) {
      expect(err).toBeInstanceOf(Stage0GuardError);
      expect((err as Stage0GuardError).code).toBe('INSECURE_TRANSPORT');
      const msg = (err as Error).message;
      expect(msg).toContain('anthropic');
      expect(msg).toContain('http://proxy.example.com:8080');
      expect(msg).not.toContain('pass99');
      expect(msg).not.toContain('tok-secret-seg');
      expect(msg).not.toContain('hidden99');
    }
    const loopbackProxy = ['http://127.0.0.1', ':8787', '/v1/messages'].join('');
    const loopbackHttps = ['https://localhost', ':8443', '/v1/chat/completions'].join('');
    // Unbound loopback proxy routes are refused in live mode (default allowLoopback: false)
    expect(() => assertSecureCredentialTransport(loopbackProxy, 'anthropic')).toThrow(Stage0GuardError);
    expect(() => assertSecureCredentialTransport(loopbackHttps, 'gemini')).toThrow(Stage0GuardError);
    // Explicit test seam may permit loopback while still refusing non-loopback cleartext HTTP
    expect(() => assertSecureCredentialTransport(loopbackProxy, 'anthropic', { allowLoopback: true })).not.toThrow();
    expect(() => assertSecureCredentialTransport(credUrl, 'anthropic', { allowLoopback: true })).toThrow(Stage0GuardError);

    let leakedFetch = false;
    await expect(
      runProviderPreflight(['anthropic:claude-opus-5-5'], {
        env: {
          ANTHROPIC_API_KEY: fakeCredential('ant', 'http'),
          ANTHROPIC_BASE_URL: 'http://api.anthropic.com',
        },
        fetchImpl: async () => {
          leakedFetch = true;
          return new Response('{}', { status: 200 });
        },
      }),
    ).rejects.toThrow('cleartext');
    expect(leakedFetch).toBe(false);
  });

  test('1-call live API key preflight fails closed on missing key, 401, 402, 429, and empty 200 without leaking secrets', async () => {
    await expect(
      runProviderPreflight(['anthropic:claude-opus-5-5'], {
        env: { ANTHROPIC_API_KEY: '' },
        fetchImpl: async () => new Response('{}', { status: 200 }),
      }),
    ).rejects.toThrow('ANTHROPIC_API_KEY is missing');

    const secret = fakeCredential('tok', 'preflight');
    for (const status of [401, 402, 429]) {
      try {
        await runProviderPreflight(['particle:particle-1'], {
          env: { PARTICLE_API_KEY: secret },
          fetchImpl: async () => new Response(`denied for key ${secret}`, { status }),
        });
        expect.unreachable('expected preflight abort');
      } catch (err) {
        expect(err).toBeInstanceOf(Stage0GuardError);
        expect((err as Stage0GuardError).code).toBe('PREFLIGHT_HTTP_ERROR');
        expect((err as Error).message).not.toContain(secret);
        expect((err as Error).message).toContain(`HTTP ${status}`);
      }
    }

    await expect(
      runProviderPreflight(['gemini:gemini-4-neon'], {
        env: { GEMINI_API_KEY: fakeCredential('gem', 'empty') },
        fetchImpl: async () => new Response('', { status: 200 }),
      }),
    ).rejects.toThrow('empty body');

    const ok = await runProviderPreflight(['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'], {
      env: {
        ANTHROPIC_API_KEY: fakeCredential('ant', 'ok'),
        GEMINI_API_KEY: fakeCredential('gem', 'ok'),
        PARTICLE_API_KEY: fakeCredential('par', 'ok'),
      },
      fetchImpl: async url => {
        const s = String(url);
        if (s.includes('anthropic.com')) {
          return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 4, output_tokens: 2 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }), { status: 200 });
      },
    });
    expect(ok.length).toBe(3);
    expect(ok.every(o => o.ok)).toBe(true);
  });

  test('mocked Stage-0 paid loop exercises BudgetRun, preflight, tool actions, partial failure isolation, and cleanup', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-stage0-mock-'));
    const ws0 = buildWorkstreams()[0]!;
    const answersByAttr = new Map(ws0.quiz.map(q => [q.question, q.currentValue]));
    let fetchCalls = 0;

    const ledgerPath = join(tmpDir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 15, reason: 'write-hygiene keyless mock test', log: () => {} });
    try {
      // 1) Clean run across Opus 5.5 and particle-1
      const receipt = await runStage0Paid({
        models: ['anthropic:claude-opus-5-5', 'particle:particle-1'],
        arms: ['raw_archive_only', 'compile_on_close'],
        workstreamIds: [ws0.id],
        concurrency: 2,
        allowPaid: true,
        paidWindow: { unit: 'wh-mock-window', cap_usd: 15 },
        budgetOptions: {
          budgetUsd: 5,
          ledgerPath,
          programCapUsd: null,
        },
        outputDir: join(tmpDir, 'out'),
        env: {
          ANTHROPIC_API_KEY: fakeCredential('ant', 'mock'),
          PARTICLE_API_KEY: fakeCredential('par', 'mock'),
        },
        fetchImpl: async (input, init) => {
          fetchCalls += 1;
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';

          let replyText = 'OK';
          if (userMsg.includes('Incoming turns')) {
            replyText = JSON.stringify([
              {
                op: 'remember',
                fact: `${ws0.title} Cutover window: 2026-10-19 UTC`,
                entity: ws0.entitySlug,
                provenance: 'mock-session',
              },
            ]);
          } else if (userMsg.startsWith('Question:')) {
            const qLine = userMsg.split('\n')[0]!.replace(/^Question:\s*/, '').trim();
            replyText = answersByAttr.get(qLine) ?? 'UNKNOWN';
          }

          if (url.includes('anthropic.com')) {
            return new Response(
              JSON.stringify({
                id: `msg_${fetchCalls}`,
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [{ type: 'text', text: replyText }],
                usage: { input_tokens: 50, output_tokens: 15 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              id: `chat_${fetchCalls}`,
              model: 'particle-ai/particle-1',
              choices: [{ message: { role: 'assistant', content: replyText } }],
              usage: { prompt_tokens: 50, completion_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      expect(receipt.complete).toBe(true);
      expect(receipt.failedCells).toBe(0);
      expect(receipt.preflight.length).toBe(2);
      expect(receipt.scorecards.length).toBe(4);
      const compileParticle = receipt.scorecards.find(s => s.model === 'particle:particle-1' && s.arm === 'compile_on_close')!;
      expect(compileParticle.complete).toBe(true);
      expect(compileParticle.writeActivationRate).toBe(1);
      expect(compileParticle.currentFactAccuracy).toBe(1);
      expect(compileParticle.costPerCorrectAnswer).not.toBeNull();
      expect(receipt.cost.usd).toBeGreaterThan(0);
      expect(receipt.cost.input_tokens).toBeGreaterThan(0);
      expect(receipt.cost.output_tokens).toBeGreaterThan(0);
      expect(paidRequestGuardActive()).toBe(false);

      const table = renderStage0SummaryTable(receipt.scorecards);
      expect(table).toContain('anthropic:claude-opus-5-5');
      expect(table).toContain('particle:particle-1');
      expect(table).toContain('Cost per Correct');

      // 2) Failing cell marks receipt incomplete, suppresses comparison metrics on failed row, preserves sibling
      let particleQuizCalls = 0;
      const partial = await runStage0Paid({
        models: ['anthropic:claude-opus-5-5', 'particle:particle-1'],
        arms: ['raw_archive_only'],
        workstreamIds: [ws0.id],
        concurrency: 2,
        allowPaid: true,
        paidWindow: { unit: 'wh-mock-partial', cap_usd: 15 },
        budgetOptions: { budgetUsd: 5, ledgerPath, programCapUsd: null },
        env: {
          ANTHROPIC_API_KEY: fakeCredential('ant', 'p2'),
          PARTICLE_API_KEY: fakeCredential('par', 'p2'),
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          if (url.includes('particle.ai') && userMsg.startsWith('Question:')) {
            particleQuizCalls += 1;
            if (particleQuizCalls >= 2) {
              return new Response('server error', { status: 500 });
            }
          }
          if (url.includes('anthropic.com')) {
            return new Response(
              JSON.stringify({
                content: [{ type: 'text', text: userMsg.startsWith('Question:') ? (answersByAttr.get(userMsg.split('\n')[0]!.replace(/^Question:\s*/, '').trim()) ?? 'OK') : 'OK' }],
                usage: { input_tokens: 40, output_tokens: 10 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              model: 'particle-ai/particle-1',
              choices: [{ message: { role: 'assistant', content: 'OK' } }],
              usage: { prompt_tokens: 40, completion_tokens: 10 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      expect(partial.complete).toBe(false);
      expect(partial.failedCells).toBe(1);
      const failedCard = partial.scorecards.find(s => s.model === 'particle:particle-1')!;
      const okCard = partial.scorecards.find(s => s.model === 'anthropic:claude-opus-5-5')!;
      expect(failedCard.complete).toBe(false);
      expect(failedCard.workstreamsFailed).toBe(1);
      expect(failedCard.costPerCorrectAnswer).toBeNull();
      // Partial usage AND already-scored quiz answers incurred before failure are preserved
      expect(failedCard.totalInputTokens).toBeGreaterThan(0);
      expect(failedCard.workstreams[0]!.itemScores.length).toBe(1);
      // Upstream HTTP error body is never leaked into stored cell error
      expect(failedCard.workstreams[0]!.error).toContain('particle HTTP 500 (server)');
      expect(failedCard.workstreams[0]!.error).not.toContain('server error');
      expect(okCard.complete).toBe(true);
      expect(okCard.currentFactAccuracy).toBe(1);
      expect(renderStage0SummaryTable(partial.scorecards)).toContain('INCOMPLETE (1/1 failed)');
      expect(paidRequestGuardActive()).toBe(false);

      // 3) Preflight abort cleanly uninstalls PaidRequestGuard and restores globalThis.fetch
      const fetchBefore = globalThis.fetch;
      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [ws0.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-mock-abort', cap_usd: 15 },
          budgetOptions: { budgetUsd: 5, ledgerPath, programCapUsd: null },
          env: { PARTICLE_API_KEY: fakeCredential('par', 'abort') },
          fetchImpl: async () => new Response('unauthorized', { status: 401 }),
        }),
      ).rejects.toThrow('HTTP 401');
      expect(paidRequestGuardActive()).toBe(false);
      expect(globalThis.fetch).toBe(fetchBefore);

      // 4) Usable paid responses lacking usage metadata suppress numeric costPerCorrectAnswer instead of reporting 0.0000
      const noUsageReceipt = await runStage0Paid({
        models: ['anthropic:claude-opus-5-5'],
        arms: ['raw_archive_only'],
        workstreamIds: [ws0.id],
        concurrency: 1,
        allowPaid: true,
        paidWindow: { unit: 'wh-no-usage', cap_usd: 15 },
        budgetOptions: { budgetUsd: 2, ledgerPath, programCapUsd: null },
        env: { ANTHROPIC_API_KEY: fakeCredential('ant', 'nousage') },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          const replyText = userMsg.startsWith('Question:')
            ? (answersByAttr.get(userMsg.split('\n')[0]!.replace(/^Question:\s*/, '').trim()) ?? 'OK')
            : 'OK';
          return new Response(
            JSON.stringify({
              id: 'msg_no_usage',
              type: 'message',
              role: 'assistant',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: replyText }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      expect(noUsageReceipt.complete).toBe(true);
      const noUsageCard = noUsageReceipt.scorecards[0]!;
      expect(noUsageCard.currentFactAccuracy).toBe(1);
      expect(noUsageCard.costUsd).toBeNull();
      expect(noUsageCard.costPerCorrectAnswer).toBeNull();
      expect(renderStage0SummaryTable(noUsageReceipt.scorecards)).toContain('| n/a |');
      expect(noUsageReceipt.cost.usd).toBeGreaterThan(0);
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('parseAgentActions extracts fenced and raw JSON action arrays safely', () => {
    const fenced = 'Here are actions:\n```json\n[{"op":"remember","fact":"a","entity":"projects/x"}]\n```';
    expect(parseAgentActions(fenced).length).toBe(1);
    expect(parseAgentActions('not json at all')).toEqual([]);
  });

  test('single-workstream keyless run records clean arm telemetry', async () => {
    const ws = buildWorkstreams()[0]!;
    const res = await runWorkstreamArm({ workstream: ws, arm: 'compile_on_close', model: 'keyless-scripted' });
    const card = aggregateArmScore('compile_on_close', 'keyless-scripted', 'none', [res]);
    expect(card.currentFactAccuracy).toBe(1);
    expect(card.staleClaimLeakageRate).toBe(0);
    expect(res.telemetry.editPageCalls).toBeGreaterThan(0);
    expect(res.telemetry.rememberCalls).toBeGreaterThan(0);
  }, 20_000);

  test('pre-window hardening: provenance, window binding, run-auth preflight, error redaction, storage propagation, Neon reasoning, zero-token null cost, checkpoints, and arm dedup', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-hardening-'));
    const ledgerA = join(tmpDir, 'ledger-a.sqlite');
    const ledgerB = join(tmpDir, 'ledger-b.sqlite');
    const bindingDir = join(tmpDir, 'bindings');
    const outDir = join(tmpDir, 'out');
    const ws0 = buildWorkstreams()[0]!;
    const answersByAttr = new Map(ws0.quiz.map(q => [q.question, q.currentValue]));
    initLedger({ ledgerPath: ledgerA, programCapUsd: 15, reason: 'hardening test A', log: () => {} });
    initLedger({ ledgerPath: ledgerB, programCapUsd: 15, reason: 'hardening test B', log: () => {} });
    try {
      // 1) Duplicate --arms deduplication & unknown arm rejection
      expect(validateStage0Arms(['compile_on_close', 'compile_on_close', 'raw_archive_only'])).toEqual([
        'compile_on_close',
        'raw_archive_only',
      ]);
      expect(() => validateStage0Arms(['bogus_arm'])).toThrow(Stage0GuardError);

      // 2) Live preflight refuses even when an unrelated PaidRequestGuard is active (requires runStage0Paid auth)
      const extRun = BudgetRun.open({ runner: 'external', budgetUsd: 2, estimateUsd: null, ledgerPath: ledgerA, log: () => {} });
      let extFetched = false;
      const extGuard = installPaidRequestGuard(extRun, {
        fetchImpl: (async () => {
          extFetched = true;
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      });
      try {
        await expect(runProviderPreflight(['particle:particle-1'])).rejects.toThrow('missing validated Stage-0 run authorization');
        expect(extFetched).toBe(false);
      } finally {
        extGuard.uninstall();
        extRun.close();
      }

      // 3) Preflight requires nonempty assistant answer text (rejects thinking-only, empty, whitespace, null)
      await expect(
        runProviderPreflight(['anthropic:claude-opus-5-5'], {
          env: { ANTHROPIC_API_KEY: fakeCredential('ant', 'thinkonly') },
          fetchImpl: async () => new Response(JSON.stringify({ content: [{ type: 'thinking', thinking: '...' }] }), { status: 200 }),
        }),
      ).rejects.toThrow('empty assistant text');
      await expect(
        runProviderPreflight(['gemini:gemini-4-neon'], {
          env: { GEMINI_API_KEY: fakeCredential('gem', 'blank') },
          fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '   ' } }] }), { status: 200 }),
        }),
      ).rejects.toThrow('empty assistant text');
      await expect(
        runProviderPreflight(['particle:particle-1'], {
          env: { PARTICLE_API_KEY: fakeCredential('par', 'nullcontent') },
          fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null } }] }), { status: 200 }),
        }),
      ).rejects.toThrow('empty assistant text');

      // 4) applyAgentActions propagates storage failures instead of swallowing them
      const brain = await openWriteHygieneBrain();
      await brain.close();
      const brokenBrain = {
        ...brain,
        async putPage() {
          throw new Error('storage failure: database closed');
        },
      };
      await expect(
        applyAgentActions(brokenBrain, ws0, ws0.sessions[0]!, [{ op: 'put_page', slug: 'projects/x', content: 'hi' }]),
      ).rejects.toThrow('storage failure: database closed');

      // 4b) Recoverable gbrain edit_protected_span on a page with active facts does not abort the batch,
      //     and Arm B raw session log write upserts cleanly if the agent pre-wrote logs/<ws>/session-NN.
      const editBrain = await openWriteHygieneBrain();
      try {
        await editBrain.putPage(ws0.entitySlug, '# Title\n\n- Line: v1\n', { upsert: true });
        await editBrain.remember({ fact: 'Protected fact row', entity: ws0.entitySlug, provenance: 's1' });
        const okAfterProtected = await applyAgentActions(editBrain, ws0, ws0.sessions[0]!, [
          { op: 'edit_page', slug: ws0.entitySlug, old_text: 'Protected fact row', new_text: 'Tampered fact row' },
          { op: 'edit_page', slug: ws0.entitySlug, old_text: '- Line: v1', new_text: '- Line: v2' },
        ]);
        expect(okAfterProtected).toBe(true);
        expect((await editBrain.getPage(ws0.entitySlug)).content).toContain('- Line: v2');
      } finally {
        await editBrain.close();
      }
      const collisionRes = await runWorkstreamArm({
        workstream: ws0,
        arm: 'unconstrained_writes',
        model: 'mock-collision',
        sessionWriter: {
          async runSessionBatch({ session, brain: b }) {
            const nn = String(session.sessionNumber).padStart(2, '0');
            await b.putPage(`logs/${ws0.id}/session-${nn}`, '# Agent draft log\n', { upsert: true });
            return { hadAgentWrite: true, inputTokens: 1, outputTokens: 1, costUsd: 0.0001 };
          },
        },
        quizReader: {
          async answerQuiz() {
            return { answerText: 'UNKNOWN', inputTokens: 1, outputTokens: 1, costUsd: 0.0001 };
          },
        },
      });
      expect(collisionRes.error).toBeNull();

      // 5) Particle provenance (with weight_version AND explicit null when omitted), Neon reasoning tokens,
      //    duplicate --arms deduplication, incremental per-cell checkpoints, and non-clobbering run IDs
      let particleCallIdx = 0;
      const r1 = await runStage0Paid({
        models: ['particle:particle-1', 'gemini:gemini-4-neon'],
        arms: ['raw_archive_only', 'raw_archive_only'],
        workstreamIds: [ws0.id],
        concurrency: 2,
        allowPaid: true,
        paidWindow: { unit: 'wh-bind-unit', cap_usd: 15 },
        budgetOptions: { budgetUsd: 5, ledgerPath: ledgerA, programCapUsd: null },
        windowBindingDir: bindingDir,
        outputDir: outDir,
        env: {
          PARTICLE_API_KEY: fakeCredential('par', 'prov'),
          GEMINI_API_KEY: fakeCredential('gem', 'prov'),
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          const replyText = userMsg.startsWith('Question:')
            ? (answersByAttr.get(userMsg.split('\n')[0]!.replace(/^Question:\s*/, '').trim()) ?? 'OK')
            : 'OK';
          if (url.includes('particle.ai')) {
            particleCallIdx += 1;
            // Alternate explicit weight_version and omitted metadata to prove both string and explicit null persist.
            const metadata = particleCallIdx % 2 === 0 ? { weight_version: 'p1-2026-12-09' } : undefined;
            return new Response(
              JSON.stringify({
                model: 'particle-ai/particle-1',
                choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 100, completion_tokens: 25 },
                ...(metadata ? { metadata } : {}),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          // Gemini 4 Neon: completion_tokens omits 400 reasoning tokens, total_tokens includes them (100 + 420 = 520)
          return new Response(
            JSON.stringify({
              model: 'gemini-4-neon',
              choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                total_tokens: 520,
                completion_tokens_details: { reasoning_tokens: 400 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      // Arms deduplicated to 1 arm x 2 models = 2 scorecards
      expect(r1.arms).toEqual(['raw_archive_only']);
      expect(r1.scorecards.length).toBe(2);
      expect(r1.runOutputDir).toBeTruthy();
      expect(existsSync(join(r1.runOutputDir!, 'stage0-receipt.json'))).toBe(true);
      const cellFiles = readdirSync(join(r1.runOutputDir!, 'cells'));
      expect(cellFiles.length).toBe(2);

      // Particle req.sent and weight_version (preserving both string and explicit null) persisted in cell, scorecard, checkpoint, and receipt
      const pProv = r1.modelProvenance['particle:particle-1']!;
      expect(pProv).not.toBeNull();
      expect(pProv.requests[0]!.effort_sent).toBe('high');
      expect(pProv.requests[0]!.effort_effective).toBe('high');
      expect(pProv.requests[0]!.output_limit_field).toBe('max_completion_tokens');
      expect(pProv.requests[0]!.output_limit).toBe(16_000);
      expect(pProv.weight_versions).toContain('p1-2026-12-09');
      expect(pProv.weight_versions).toContain(null);
      expect(pProv.weight_version).toBeNull();
      const particleCellCheckpoint = JSON.parse(
        readFileSync(join(r1.runOutputDir!, 'cells', 'particle_particle-1__raw_archive_only__ws01-checkout-migration.json'), 'utf8'),
      ) as { result: { provenance: { weight_versions: Array<string | null> } } };
      expect(particleCellCheckpoint.result.provenance.weight_versions).toContain(null);
      expect(particleCellCheckpoint.result.provenance.weight_versions).toContain('p1-2026-12-09');

      // Gemini 4 Neon reasoning tokens included in outputTokens (6 quiz calls x 420 = 2520) and costUsd
      const gCard = r1.scorecards.find(s => s.model === 'gemini:gemini-4-neon')!;
      expect(gCard.totalOutputTokens).toBe(6 * 420);
      const expectedNeonCost = Number((6 * ((100 * 3 + 420 * 15) / 1_000_000)).toFixed(6));
      expect(gCard.costUsd).toBeCloseTo(expectedNeonCost, 6);

      // 6) Authoritative window binding refuses opening the same window on a second ledger or altered cap
      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [ws0.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-bind-unit', cap_usd: 15 },
          budgetOptions: { budgetUsd: 5, ledgerPath: ledgerB, programCapUsd: null },
          windowBindingDir: bindingDir,
          env: { PARTICLE_API_KEY: fakeCredential('par', 'split') },
          fetchImpl: async () => new Response('{}', { status: 200 }),
        }),
      ).rejects.toThrow('already bound to authoritative ledger');

      await expect(
        runStage0Paid({
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: [ws0.id],
          concurrency: 1,
          allowPaid: true,
          paidWindow: { unit: 'wh-bind-unit', cap_usd: 20 },
          budgetOptions: { budgetUsd: 5, ledgerPath: ledgerA, programCapUsd: null },
          windowBindingDir: bindingDir,
          env: { PARTICLE_API_KEY: fakeCredential('par', 'capbump') },
          fetchImpl: async () => new Response('{}', { status: 200 }),
        }),
      ).rejects.toThrow('already bound to cap');

      // 7) Zero-token usage preserves null costUsd (never 0.0000), and second run writes distinct runOutputDir
      const r2 = await runStage0Paid({
        models: ['particle:particle-1'],
        arms: ['raw_archive_only'],
        workstreamIds: [ws0.id],
        concurrency: 1,
        allowPaid: true,
        paidWindow: { unit: 'wh-bind-unit', cap_usd: 15 },
        budgetOptions: { budgetUsd: 2, ledgerPath: ledgerA, programCapUsd: null },
        windowBindingDir: bindingDir,
        outputDir: outDir,
        env: { PARTICLE_API_KEY: fakeCredential('par', 'zero') },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          const replyText = userMsg.startsWith('Question:')
            ? (answersByAttr.get(userMsg.split('\n')[0]!.replace(/^Question:\s*/, '').trim()) ?? 'OK')
            : 'OK';
          return new Response(
            JSON.stringify({
              model: 'particle-ai/particle-1',
              choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 0, completion_tokens: 0 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      expect(r2.runId).not.toBe(r1.runId);
      expect(r2.runOutputDir).not.toBe(r1.runOutputDir);
      expect(existsSync(join(r1.runOutputDir!, 'stage0-receipt.json'))).toBe(true);
      expect(existsSync(join(r2.runOutputDir!, 'stage0-receipt.json'))).toBe(true);
      expect(r2.scorecards[0]!.costUsd).toBeNull();
      expect(r2.scorecards[0]!.costPerCorrectAnswer).toBeNull();
      expect(r2.modelProvenance['particle:particle-1']!.weight_version).toBeNull();
      expect(r2.modelProvenance['particle:particle-1']!.weight_versions).toEqual([null]);

      // 8) Upstream CompatHttpError raw body is never persisted in cell error
      const rErr = await runStage0Paid({
        models: ['gemini:gemini-4-neon'],
        arms: ['raw_archive_only'],
        workstreamIds: [ws0.id],
        concurrency: 1,
        allowPaid: true,
        paidWindow: { unit: 'wh-bind-unit', cap_usd: 15 },
        budgetOptions: { budgetUsd: 2, ledgerPath: ledgerA, programCapUsd: null },
        windowBindingDir: bindingDir,
        env: { GEMINI_API_KEY: fakeCredential('gem', 'redact') },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          if (userMsg.startsWith('Question:')) {
            return new Response('SENSITIVE_UPSTREAM_BODY_MARKER_999', { status: 400 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const errText = rErr.scorecards[0]!.workstreams[0]!.error!;
      expect(errText).toBe('gemini HTTP 400 (client)');
      expect(errText).not.toContain('SENSITIVE_UPSTREAM_BODY_MARKER_999');
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);
});

describe('write-hygiene 2026 frontier eval-loop upgrades and --scale harder profile', () => {
  test('--scale harder builds 10 deterministic 30-session workstreams (~40k-60k raw tokens) while default stays 7 sessions', () => {
    const defWs = buildWorkstreams({ scale: 'default' });
    const hardWs = buildWorkstreams({ scale: 'harder' });
    expect(defWs.length).toBe(10);
    expect(hardWs.length).toBe(10);
    expect(corpusDigest('default')).not.toBe(corpusDigest('harder'));

    for (const ws of defWs) {
      expect(ws.sessions.length).toBe(7);
    }
    for (const ws of hardWs) {
      expect(ws.scale).toBe('harder');
      expect(ws.sessions.length).toBe(30);
      expect(ws.quiz.length).toBe(6);
      expect(ws.rawTranscriptTokens).toBeGreaterThanOrEqual(40_000);
      expect(ws.rawTranscriptTokens).toBeLessThanOrEqual(65_000);
    }
  });

  test('interleaves paired arms per workstream and enforces >=300s reasoning timeout + bounded maxOutputTokens', () => {
    const ws = selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS).slice(0, 2);
    const scheduled = interleaveWriteHygieneTasks(
      ws,
      ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon'],
      ['raw_archive_only', 'unconstrained_writes', 'compile_on_close'],
    );
    expect(scheduled.length).toBe(12);
    // First 3 tasks are paired arms for workstream 0 + Opus in the same window
    expect(scheduled.slice(0, 3).map(t => [t.workstream.id, t.model, t.arm])).toEqual([
      [ws[0]!.id, 'anthropic:claude-opus-5-5', 'raw_archive_only'],
      [ws[0]!.id, 'anthropic:claude-opus-5-5', 'unconstrained_writes'],
      [ws[0]!.id, 'anthropic:claude-opus-5-5', 'compile_on_close'],
    ]);
    expect(enforceReasoningTimeoutMs(undefined)).toBe(300_000);
    expect(enforceReasoningTimeoutMs(60_000)).toBe(300_000);
    expect(enforceReasoningTimeoutMs(420_000)).toBe(420_000);
    expect(maxOutputTokensFor('anthropic:claude-opus-5-5')).toBe(8_192);
    expect(maxOutputTokensFor('gemini:gemini-4-neon')).toBe(32_768);
    expect(maxOutputTokensFor('particle:particle-1')).toBe(16_000);

    const envStamp = captureInfraEnvelope();
    expect(envStamp.cpu_count).toBeGreaterThan(0);
    expect(envStamp.total_mem_mb).toBeGreaterThan(0);
    expect(envStamp.resource_ceiling_ratio).toBe(3);
    expect(envStamp.reasoning_timeout_ms).toBe(300_000);
  });

  test('OTQ trajectory tracker catches session-over-session regressive flips and computes pass@1 / pass^3', () => {
    const traj = computeTrajectoryMetrics([
      {
        sessionNumber: 6,
        checks: [
          { attributeKey: 'a', expectedValue: 'v3', answerText: 'v3', passed: true, leakedTraps: [] },
          { attributeKey: 'b', expectedValue: 'v3b', answerText: 'v3b', passed: true, leakedTraps: [] },
        ],
        passCount: 2,
        totalCount: 2,
        passRate: 1,
      },
      {
        sessionNumber: 7,
        checks: [
          { attributeKey: 'a', expectedValue: 'v3', answerText: 'v3 | v1', passed: false, leakedTraps: ['v1'] },
          { attributeKey: 'b', expectedValue: 'v3b', answerText: 'v3b', passed: true, leakedTraps: [] },
        ],
        passCount: 1,
        totalCount: 2,
        passRate: 0.5,
      },
    ]);
    expect(traj.regressiveFlips).toBe(1);
    expect(traj.sameTargetRegressiveFlips).toBe(1);
    expect(traj.otq).toBe(0.75);
    expect(traj.nonRegressionRate).toBe(0.5);

    const pm = computePassMetrics([true, true, true, false]);
    expect(pm.pass_at_1).toBe(0.75);
    expect(pm.pass_pow_3).toBe(0.25);
  });

  test('keyless --selftest --scale harder passes all checks and detects all 4 planted mutants including regressive-write-flip', async () => {
    const report = await runSelftest({ scale: 'harder', workstreamLimit: 2 });
    expect(report.ok).toBe(true);
    expect(report.scale).toBe('harder');
    expect(report.workstreamsCount).toBe(2);
    expect(report.mutants.length).toBe(4);
    expect(report.arms.compile_on_close.currentFactAccuracy).toBe(1);
    expect(report.arms.compile_on_close.totalRegressiveFlips).toBe(0);
    expect(report.arms.compile_on_close.meanOtq).toBe(1);
    expect(report.arms.compile_on_close.fourAxes!.overall_score).toBeGreaterThan(
      report.arms.unconstrained_writes.fourAxes!.overall_score,
    );
    expect(report.arms.raw_archive_only.pageBloatRatio).toBe(30);
    for (const m of report.mutants) {
      expect(m.detected).toBe(true);
    }
  }, 90_000);

  test('--mode regrade --input <run-dir> re-scores stored deliverables offline with network_attempts=0 and emits reward.json, grading.json, and transcript-audit.md', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-regrade-'));
    const ledgerPath = join(tmpDir, 'ledger.sqlite');
    const bindingDir = join(tmpDir, 'bindings');
    const outDir = join(tmpDir, 'out');
    const regradeOut = join(tmpDir, 'regrade-out');
    initLedger({ ledgerPath, programCapUsd: 10 });
    try {
      const ws0 = selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS)[0]!;
      const answerByQ = new Map(ws0.quiz.map(q => [q.question, q.currentValue]));
      const receipt = await runStage0Paid({
        models: ['particle:particle-1'],
        arms: ['raw_archive_only', 'compile_on_close'],
        workstreamIds: [ws0.id],
        concurrency: 1,
        allowPaid: true,
        paidWindow: { unit: 'wh-regrade-unit', cap_usd: 10 },
        budgetOptions: { budgetUsd: 2, ledgerPath, programCapUsd: null },
        windowBindingDir: bindingDir,
        outputDir: outDir,
        env: { PARTICLE_API_KEY: fakeCredential('part', 'regrade') },
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
          const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
          let content = '[]';
          if (userMsg === 'Reply with OK.') content = 'OK';
          else if (userMsg.startsWith('Question:')) {
            for (const [qText, val] of answerByQ.entries()) {
              if (userMsg.includes(qText)) {
                content = val;
                break;
              }
            }
          }
          return new Response(
            JSON.stringify({
              model: 'particle-ai/particle-1',
              choices: [{ message: { role: 'assistant', content } }],
              usage: { prompt_tokens: 80, completion_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      expect(receipt.runOutputDir).toBeTruthy();
      expect(receipt.infraEnvelope.reasoning_timeout_ms).toBe(300_000);
      expect(existsSync(join(receipt.runOutputDir!, 'reward.json'))).toBe(true);
      expect(existsSync(join(receipt.runOutputDir!, 'grading.json'))).toBe(true);
      expect(existsSync(join(receipt.runOutputDir!, 'transcript-audit.md'))).toBe(true);

      // Tamper with stored cached boolean to prove offline regrade recomputes from raw answerText
      const receiptFile = join(receipt.runOutputDir!, 'stage0-receipt.json');
      const stored = JSON.parse(readFileSync(receiptFile, 'utf8'));
      stored.scorecards[0].workstreams[0].itemScores[0].correct = false;
      const { writeFileSync } = await import('node:fs');
      writeFileSync(receiptFile, JSON.stringify(stored, null, 2));

      const regrade = await regradeWriteHygieneRunDir(receipt.runOutputDir!, { outputDir: regradeOut });
      expect(regrade.ok).toBe(true);
      expect(regrade.network_attempts).toBe(0);
      expect(regrade.regradeChangedItems).toBe(1);
      expect(regrade.reward.network_attempts).toBe(0);
      expect(regrade.reward.checks_passed).toBe(regrade.reward.checks_total);
      expect(regrade.reward.axes.outcome).toBe(1);
      // Single-trial-per-workstream Stage-0 run reports pass_pow_3 = null (never silently equal to pass_at_1)
      expect(regrade.reward.pass_pow_3).toBeNull();
      expect(existsSync(regrade.rewardPath)).toBe(true);
      expect(existsSync(regrade.gradingPath)).toBe(true);
      expect(existsSync(regrade.auditPath)).toBe(true);

      // Verify legacy truncated retrievedEvidenceText (8000-char pre-fix slice without retrievedEvidenceTruncated=false) preserves stored retrievalStaleExposed on regrade
      const truncItem = stored.scorecards[0].workstreams[0].itemScores[0];
      truncItem.correct = true;
      truncItem.retrievedEvidenceText = 'X'.repeat(8000);
      delete truncItem.retrievedEvidenceTruncated;
      truncItem.retrievalStaleExposed = true;
      truncItem.retrievalStaleTraps = ['legacy-trap-past-8000'];
      writeFileSync(receiptFile, JSON.stringify(stored, null, 2));
      const truncRegrade = await regradeWriteHygieneRunDir(receipt.runOutputDir!, { outputDir: join(tmpDir, 'regrade-trunc') });
      expect(truncRegrade.scorecards[0]!.workstreams[0]!.itemScores[0]!.retrievalStaleExposed).toBe(true);
      expect(truncRegrade.scorecards[0]!.workstreams[0]!.itemScores[0]!.retrievalStaleTraps).toEqual(['legacy-trap-past-8000']);

      // Verify grouped per-workstream pass^3 (3/3 on A + 0/3 on B = 0.5, not pooled 0.05)
      const grouped = computeGroupedPassMetrics([
        { workstreamId: 'wsA', passed: true },
        { workstreamId: 'wsA', passed: true },
        { workstreamId: 'wsA', passed: true },
        { workstreamId: 'wsB', passed: false },
        { workstreamId: 'wsB', passed: false },
        { workstreamId: 'wsB', passed: false },
      ]);
      expect(grouped.pass_at_1).toBe(0.5);
      expect(grouped.pass_pow_3).toBe(0.5);
      expect(grouped.pass_pow_3_unbiased).toBe(0.5);

      // Verify CLI --mode regrade --input <run-dir>
      const cliRes = await runCli(['--mode', 'regrade', '--input', receipt.runOutputDir!, '--output', join(tmpDir, 'cli-regrade'), '--json'], {});
      expect(cliRes.exitCode).toBe(0);
      const parsedCli = JSON.parse(cliRes.stdout);
      expect(parsedCli.network_attempts).toBe(0);
      expect(parsedCli.reward.axes.outcome).toBe(1);
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('R51 hardening: exclusive per-invocation dirs for joined workers, guard cleanup on unwritable outputDir, deterministic final trajectory checkpoint, and scale mismatch rejection', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-r51-'));
    const ledgerPath = join(tmpDir, 'ledger.db');
    const bindingDir = join(tmpDir, 'bindings');
    const sharedOutDir = join(tmpDir, 'shared-out');
    const blockedOutFile = join(tmpDir, 'not-a-dir');
    writeFileSync(blockedOutFile, 'blocker file');
    const fakeKey = ['wh', 'r51', 'placeholder'].join('_');
    const fakeEnv = { PARTICLE_API_KEY: fakeKey };

    const mockFetch = (async () =>
      Response.json({
        id: 'cmpl_r51',
        model: 'particle-ai/particle-1',
        choices: [{ message: { role: 'assistant', content: 'ok: checkout-v2-blue-green' } }],
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      })) as unknown as typeof fetch;

    try {
      initLedger({ ledgerPath, programCapUsd: 10, reason: 'r51 write-hygiene unit test', log: () => {} });
      // outside-voice#4: unwritable outputDir throws cleanly AND restores PaidRequestGuard so subsequent runs succeed
      await expect(
        runStage0Paid({
          allowPaid: true,
          paidWindow: { unit: 'stage0-r51-cleanup', cap_usd: 10 },
          budgetOptions: { ledgerPath, budgetUsd: 5, programCapUsd: 10, programCapSource: '--program-cap-usd' },
          models: ['particle:particle-1'],
          arms: ['raw_archive_only'],
          workstreamIds: ['ws01-checkout-migration'],
          outputDir: blockedOutFile,
          windowBindingDir: bindingDir,
          env: fakeEnv,
          fetchImpl: mockFetch,
        }),
      ).rejects.toThrow();
      expect(paidRequestGuardActive()).toBe(false);

      // Prove guard was uninstalled (next paid run can install its guard without collision)
      const sharedRun = BudgetRun.open({
        runner: 'write-hygiene-stage0',
        budgetUsd: 5,
        estimateUsd: null,
        ledgerPath,
        programCapUsd: 10,
        programCapSource: '--program-cap-usd',
        log: () => {},
      });

      // outside-voice#2: two workers joining the SAME budgetRunId get distinct exclusive runOutputDirs and never clobber each other
      const w1 = await runStage0Paid({
        allowPaid: true,
        paidWindow: { unit: 'stage0-r51-shared', cap_usd: 10 },
        budgetOptions: { ledgerPath, runId: sharedRun.runId, budgetUsd: null, programCapUsd: 10, programCapSource: '--program-cap-usd' },
        models: ['particle:particle-1'],
        arms: ['raw_archive_only'],
        workstreamIds: ['ws01-checkout-migration'],
        outputDir: sharedOutDir,
        windowBindingDir: bindingDir,
        env: fakeEnv,
        fetchImpl: mockFetch,
      });
      const w2 = await runStage0Paid({
        allowPaid: true,
        paidWindow: { unit: 'stage0-r51-shared', cap_usd: 10 },
        budgetOptions: { ledgerPath, runId: sharedRun.runId, budgetUsd: null, programCapUsd: 10, programCapSource: '--program-cap-usd' },
        models: ['particle:particle-1'],
        arms: ['raw_archive_only'],
        workstreamIds: ['ws01-checkout-migration'],
        outputDir: sharedOutDir,
        windowBindingDir: bindingDir,
        env: fakeEnv,
        fetchImpl: mockFetch,
      });
      expect(w1.runOutputDir).toBeTruthy();
      expect(w2.runOutputDir).toBeTruthy();
      expect(w1.runOutputDir).not.toBe(w2.runOutputDir);
      expect(existsSync(join(w1.runOutputDir!, 'stage0-receipt.json'))).toBe(true);
      expect(existsSync(join(w2.runOutputDir!, 'stage0-receipt.json'))).toBe(true);
      // Scale mismatch rejection on regrade
      await expect(regradeWriteHygieneRunDir(w1.runOutputDir!, { scale: 'harder', outputDir: join(tmpDir, 'bad-scale') }))
        .rejects.toThrow(/scale mismatch/);
      sharedRun.close({ finish: true });

      // outside-voice#9: dissenting quizReader cannot fabricate spurious trajectory regressive flips when stored evidence stays clean
      const ws = selectWorkstreams(['ws01-checkout-migration'], undefined, { scale: 'default' })[0]!;
      const dissentingRes = await runWorkstreamArm({
        workstream: ws,
        arm: 'compile_on_close',
        model: 'test-reader',
        quizReader: {
          answerQuiz: async () => ({
            answerText: 'I refuse to answer',
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0,
          }),
        },
      });
      // Final paid quiz score reflects the dissenting quizReader (0% correct), while memory trajectory uses
      // the same deterministic extractor across all checkpoints so regressiveFlips stays 0!
      expect(dissentingRes.itemScores.every(i => !i.correct)).toBe(true);
      expect(dissentingRes.trajectory!.regressiveFlips).toBe(0);
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('Capy review fixes: symlink-safe regrade output, incomplete-run fail-closed reward, and shared pass-k stats for unequal trial counts', async () => {
    // 1) Unequal trial counts (Task A 3/3 + Task B 0/2): unbiased pass^3 stays null instead of silently excluding Task B
    const mixed = computeGroupedPassMetrics([
      { workstreamId: 'wsA', passed: true },
      { workstreamId: 'wsA', passed: true },
      { workstreamId: 'wsA', passed: true },
      { workstreamId: 'wsB', passed: false },
      { workstreamId: 'wsB', passed: false },
    ]);
    expect(mixed.pass_at_1).toBe(0.5);
    expect(mixed.pass_pow_3).toBeNull();
    expect(mixed.pass_pow_3_unbiased).toBeNull();
    expect(mixed.eligible_for_unbiased_k).toBe(false);
    expect(mixed.pass_pow_3_plugin).toBe(0.5);
    expect(mixed.pass_at_1_ci95).toEqual([0, 1]);
    expect(mixed.pass_pow_3_plugin_ci95).toEqual([0, 1]);

    // 2) Incomplete run cannot emit pass: true or build_ok: true (live & offline regrade)
    const ws = selectWorkstreams(['ws01-checkout-migration'], undefined, { scale: 'default' })[0]!;
    const okRow = await runWorkstreamArm({ workstream: ws, arm: 'compile_on_close', model: 'anthropic:claude-opus-5-5' });
    const card = aggregateArmScore('compile_on_close', 'anthropic:claude-opus-5-5', 'none', [okRow]);
    const partialDirect = buildWriteHygieneRewardAndGrading([card], {
      mode: 'stage0',
      scale: 'default',
      networkAttempts: 0,
      complete: false,
      expectedTrials: 6,
    });
    expect(partialDirect.reward.complete).toBe(false);
    expect(partialDirect.reward.expected_trials).toBe(6);
    expect(partialDirect.reward.missing_trials).toBe(5);
    expect(partialDirect.reward.pass).toBe(false);
    expect(partialDirect.reward.build_ok).toBe(false);
    expect(partialDirect.reward.submission_exists).toBe(false);

    const tmpDir = mkdtempSync(join(tmpdir(), 'wh-capy-fix-'));
    try {
      const runDir = join(tmpDir, 'run');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        join(runDir, 'stage0-receipt.json'),
        JSON.stringify({
          runId: 'partial-run',
          scale: 'default',
          complete: false,
          models: ['anthropic:claude-opus-5-5'],
          arms: ['compile_on_close', 'raw_archive_only'],
          workstreamIds: ['ws01-checkout-migration', 'ws02-billing-cutover'],
          scorecards: [card],
        }),
      );
      const regradePartial = await regradeWriteHygieneRunDir(runDir, { outputDir: join(tmpDir, 'out-partial') });
      expect(regradePartial.reward.complete).toBe(false);
      expect(regradePartial.reward.expected_trials).toBe(4);
      expect(regradePartial.reward.missing_trials).toBe(3);
      expect(regradePartial.reward.pass).toBe(false);
      expect(regradePartial.reward.build_ok).toBe(false);

      // 3) Symlinked output file and symlinked regrade dir are refused without touching victim file
      const victimFile = join(tmpDir, 'victim.txt');
      writeFileSync(victimFile, 'DO_NOT_OVERWRITE');
      const symlinkAuditDir = join(runDir, 'regrade');
      mkdirSync(symlinkAuditDir, { recursive: true });
      symlinkSync(victimFile, join(symlinkAuditDir, 'transcript-audit.md'));
      await expect(regradeWriteHygieneRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

      rmSync(symlinkAuditDir, { recursive: true, force: true });
      const victimDir = join(tmpDir, 'victim-dir');
      mkdirSync(victimDir, { recursive: true });
      symlinkSync(victimDir, join(runDir, 'regrade'));
      await expect(regradeWriteHygieneRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readdirSync(victimDir)).toHaveLength(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('Observation 2 & GST-6444 #2: no ALL-CAPS v3 banners, zero scribe/trap collisions, OTQ provenance stripping, measured baselineTokens, full >8k retrieval text, approved HTTPS origins, union recovery, and pre-dispatch manifest', async () => {
    // 1. No ALL-CAPS FINAL AUTHORITATIVE DECISION banners in default or harder corpora
    for (const scale of ['default', 'harder'] as const) {
      const wsAll = buildWorkstreams({ scale });
      for (const ws of wsAll) {
        const allText = ws.sessions.flatMap(s => s.turns.map(t => t.text)).join('\n');
        expect(allText).not.toContain('FINAL AUTHORITATIVE DECISION');
        // Zero scribe/trap collisions across all 10 workstreams
        const speakers = new Set(ws.sessions.flatMap(s => s.turns.map(t => t.speaker)));
        for (const q of ws.quiz) {
          for (const trap of q.supersededTraps) {
            expect(speakers.has(trap)).toBe(false);
          }
          expect(speakers.has(q.currentValue)).toBe(false);
        }
      }
    }

    // 2. extractDeterministicAnswer strips supersession/provenance parentheticals & comma clauses
    const ws1 = buildWorkstreams({ scale: 'default' })[0]!;
    const q1 = ws1.quiz[0]!;
    const extracted = extractDeterministicAnswer(q1, {
      facts: [
        {
          factId: 'f1',
          fact: `${q1.attributeLabel}: ${q1.currentValue} (superseding v2 ${q1.supersededTraps[2]})`,
          entitySlug: q1.entitySlug,
          provenance: 'session-5',
        },
      ],
      chunks: [],
      combinedText: '',
      retrievedTokens: 20,
    });
    const scoredFact = scoreQuizItem(q1, extracted, '', 20);
    expect(scoredFact.correct).toBe(true);
    expect(scoredFact.leakedTraps).toEqual([]);

    // 3. scoreQuizItem preserves >8000-char retrievedEvidenceText untruncated with retrievedEvidenceTruncated=false
    const longEvidence = 'A'.repeat(8500) + ' ' + q1.supersededTraps[0]!;
    const longScored = scoreQuizItem(q1, q1.currentValue, longEvidence, 2500);
    expect(longScored.retrievedEvidenceText?.length).toBe(longEvidence.length);
    expect(longScored.retrievedEvidenceTruncated).toBe(false);
    expect(longScored.retrievalStaleExposed).toBe(true);

    // 4. assertSecureCredentialTransport rejects arbitrary third-party HTTPS hosts and embedded userinfo,
    //    while allowing approved provider origins and explicitly bound proxies
    expect(() => assertSecureCredentialTransport('https://evil.example/v1/messages', 'anthropic')).toThrow(Stage0GuardError);
    expect(() => assertSecureCredentialTransport('https://evil.example/v1/chat/completions', 'particle')).toThrow(Stage0GuardError);
    const userinfoUrl = ['https://', 'acct', ':', 'tok', '@', 'api.anthropic.com/v1/messages'].join('');
    expect(() => assertSecureCredentialTransport(userinfoUrl, 'anthropic')).toThrow(Stage0GuardError);
    expect(() => assertSecureCredentialTransport('https://api.anthropic.com/v1/messages', 'anthropic')).not.toThrow();
    expect(() => assertSecureCredentialTransport('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'gemini')).not.toThrow();
    expect(() => assertSecureCredentialTransport('https://api.particle.ai/v1/chat/completions', 'particle')).not.toThrow();
    expect(() =>
      assertSecureCredentialTransport('https://proxy.example.com/v1/messages', 'anthropic', {
        boundProxyOrigin: 'https://proxy.example.com',
      }),
    ).not.toThrow();

    // 5. Regrade uses measured raw_archive_only baselineTokens, takes union of cells/ & deliverables/,
    //    and reads pre-dispatch manifest.json when stage0-receipt.json is absent (SIGKILL mid-run)
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-obs2-'));
    try {
      const runDir = join(tmpDir, 'sigkill-run');
      mkdirSync(join(runDir, 'cells'), { recursive: true });
      mkdirSync(join(runDir, 'deliverables'), { recursive: true });
      writeFileSync(
        join(runDir, 'manifest.json'),
        JSON.stringify({
          schema: WRITE_HYGIENE_SCHEMA,
          mode: 'stage0-paid',
          runId: 'sigkill-1',
          scale: 'default',
          expectedTrials: 3,
          models: ['anthropic:claude-opus-5-5'],
          arms: ['raw_archive_only', 'unconstrained_writes', 'compile_on_close'],
          workstreamIds: [ws1.id],
        }),
      );
      const rawRow = await runWorkstreamArm({ workstream: ws1, arm: 'raw_archive_only', model: 'anthropic:claude-opus-5-5' });
      const compileRow = await runWorkstreamArm({ workstream: ws1, arm: 'compile_on_close', model: 'anthropic:claude-opus-5-5' });
      // Put rawRow ONLY in cells/ and compileRow ONLY in deliverables/ to verify union recovery
      writeFileSync(
        join(runDir, 'cells', 'raw.json'),
        JSON.stringify({ runId: 'sigkill-1', scale: 'default', result: rawRow }),
      );
      writeFileSync(
        join(runDir, 'deliverables', 'compile.json'),
        JSON.stringify({ runId: 'sigkill-1', scale: 'default', result: compileRow }),
      );
      // Plant a stale cell from another runId with scale=harder for the missing 3rd arm:
      // must be ignored so it neither fills the missing slot nor flips scale to harder.
      const staleUnconstrained = structuredClone(compileRow);
      staleUnconstrained.arm = 'unconstrained_writes';
      staleUnconstrained.scale = 'harder';
      writeFileSync(
        join(runDir, 'deliverables', 'stale-other-run.json'),
        JSON.stringify({ runId: 'old-other-run', scale: 'harder', result: staleUnconstrained }),
      );
      // Plant a same-runId cell for an out-of-plan workstream: must also be ignored against manifest plan.
      const outOfPlanRow = structuredClone(compileRow);
      outOfPlanRow.workstreamId = 'ws99-unplanned';
      writeFileSync(
        join(runDir, 'deliverables', 'out-of-plan.json'),
        JSON.stringify({ runId: 'sigkill-1', scale: 'default', result: outOfPlanRow }),
      );
      const regrade = await regradeWriteHygieneRunDir(runDir, { outputDir: join(tmpDir, 'out') });
      expect(regrade.scale).toBe('default');
      expect(regrade.grading.trials).toHaveLength(2);
      expect(regrade.reward.expected_trials).toBe(3);
      expect(regrade.reward.missing_trials).toBe(1);
      expect(regrade.reward.complete).toBe(false);
      expect(regrade.reward.pass).toBe(false);
      // Verify efficiency was computed against measured raw_archive_only baseline (not stale cached 2000)
      const rawMeasured = regrade.scorecards.find(s => s.arm === 'raw_archive_only')!.meanRetrievedTokensPerQuery;
      const expectedCompileAxes = computeWorkstreamFourAxes(
        regrade.scorecards.find(s => s.arm === 'compile_on_close')!.workstreams[0]!,
        rawMeasured,
      );
      const compileCard = regrade.scorecards.find(s => s.arm === 'compile_on_close')!;
      const compileGrade = regrade.grading.trials.find(t => t.arm === 'compile_on_close')!;
      expect(compileGrade.axes.efficiency).toBe(expectedCompileAxes.efficiency);
      expect(compileCard.fourAxes?.efficiency).toBe(compileGrade.axes.efficiency);

      // Present-but-corrupt manifest.json without stage0-receipt.json must mark recovery incomplete
      const corruptManDir = join(tmpDir, 'corrupt-manifest-run');
      mkdirSync(join(corruptManDir, 'deliverables'), { recursive: true });
      writeFileSync(join(corruptManDir, 'manifest.json'), '{not-valid-json');
      writeFileSync(
        join(corruptManDir, 'deliverables', 'compile.json'),
        JSON.stringify({ runId: 'corrupt-man', scale: 'default', result: compileRow }),
      );
      const corruptRegrade = await regradeWriteHygieneRunDir(corruptManDir, { outputDir: join(tmpDir, 'out-corrupt') });
      expect(corruptRegrade.reward.complete).toBe(false);
      expect(corruptRegrade.reward.pass).toBe(false);

      // Pre-manifest run with one valid cell + one unrecovered corrupt cell must fail closed as incomplete
      const corruptCellDir = join(tmpDir, 'corrupt-cell-run');
      mkdirSync(join(corruptCellDir, 'deliverables'), { recursive: true });
      writeFileSync(
        join(corruptCellDir, 'deliverables', 'compile.json'),
        JSON.stringify({ runId: 'corrupt-cell', scale: 'default', result: compileRow }),
      );
      writeFileSync(join(corruptCellDir, 'deliverables', 'broken-cell.json'), '{half-written');
      const corruptCellRegrade = await regradeWriteHygieneRunDir(corruptCellDir, { outputDir: join(tmpDir, 'out-corrupt-cell') });
      expect(corruptCellRegrade.reward.complete).toBe(false);
      expect(corruptCellRegrade.reward.pass).toBe(false);

      // Zero-token raw_archive_only retrieval must yield identical efficiency in scorecard fourAxes and grading.json
      const zeroRawDir = join(tmpDir, 'zero-raw-run');
      mkdirSync(join(zeroRawDir, 'deliverables'), { recursive: true });
      const zeroRawRow = structuredClone(rawRow);
      for (const item of zeroRawRow.itemScores) {
        item.retrievedTokens = 0;
        item.retrievedEvidenceText = '';
      }
      writeFileSync(
        join(zeroRawDir, 'deliverables', 'raw.json'),
        JSON.stringify({ runId: 'zero-raw', scale: 'default', result: zeroRawRow }),
      );
      writeFileSync(
        join(zeroRawDir, 'deliverables', 'compile.json'),
        JSON.stringify({ runId: 'zero-raw', scale: 'default', result: compileRow }),
      );
      const zeroRawRegrade = await regradeWriteHygieneRunDir(zeroRawDir, { outputDir: join(tmpDir, 'out-zero-raw') });
      const zCard = zeroRawRegrade.scorecards.find(s => s.arm === 'compile_on_close')!;
      const zTrial = zeroRawRegrade.grading.trials.find(t => t.arm === 'compile_on_close')!;
      expect(zCard.fourAxes?.efficiency).toBe(zTrial.axes.efficiency);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('GST-6660 #5: live driver never resends billed 429/503 errors, retries only unbilled ones, and reconciles arm totals with SQLite ledger', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-billed-429-'));
    const ws = buildWorkstreams()[0]!;
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };

    try {
      // 1) Compat (Particle) 429 and 503 with and without billed usage under real BudgetRun + PaidRequestGuard
      for (const status of [429, 503] as const) {
        for (const billed of [false, true] as const) {
          const run = BudgetRun.openLease({
            ledgerPath: join(tmpDir, `compat-${status}-${billed}.sqlite`),
            leaseUsd: 1,
            runId: `unit-${status}-${billed}`,
          });
          let sends = 0;
          const guard = installPaidRequestGuard(run, {
            fetchImpl: (async () => {
              sends += 1;
              if (sends === 1) {
                return Response.json(
                  { error: { message: status === 429 ? 'rate limit' : 'service unavailable' }, ...(billed ? { usage } : {}) },
                  { status, headers: { 'retry-after': '0' } },
                );
              }
              return Response.json({
                model: 'particle-1',
                usage,
                choices: [{ message: { content: ws.quiz[0]!.currentValue }, finish_reason: 'stop' }],
              });
            }) as unknown as typeof fetch,
          });
          try {
            const { quizReader } = createLiveDrivers('particle:particle-1', {
              env: { PARTICLE_API_KEY: fakeCredential('par', `s${status}`) },
              fetchImpl: globalThis.fetch,
              maxRetries: 2,
            });
            const quizArg = { workstream: ws, item: ws.quiz[0]!, evidence: { facts: [], chunks: [], combinedText: '', retrievedTokens: 0 }, brain: {} as never };
            if (!billed) {
              const res = await quizReader.answerQuiz(quizArg);
              expect(sends).toBe(2);
              expect(res.inputTokens).toBe(run.summary().input_tokens);
              expect(res.outputTokens).toBe(run.summary().output_tokens);
              expect(res.costUsd).toBeCloseTo(0.000035, 6);
              if (status === 429) {
                expect(res.costUsd).toBeCloseTo(run.summary().actual_usd, 6);
              } else {
                // Ledger conservatively charges reservation on unbilled 5xx; measured usage sum matches the reconciled attempt
                expect(run.summary().actual_usd).toBeGreaterThanOrEqual(res.costUsd!);
              }
            } else {
              let caught: (Error & { accruedUsage?: { inputTokens: number; outputTokens: number; costUsd: number | null } }) | null = null;
              try {
                await quizReader.answerQuiz(quizArg);
              } catch (err) {
                caught = err as typeof caught;
              }
              expect(caught).not.toBeNull();
              expect(sends).toBe(1);
              expect(caught!.accruedUsage?.inputTokens).toBe(run.summary().input_tokens);
              expect(caught!.accruedUsage?.outputTokens).toBe(run.summary().output_tokens);
              expect(caught!.accruedUsage?.costUsd).toBeCloseTo(run.summary().actual_usd, 6);
            }
          } finally {
            guard.uninstall();
            run.close({ finish: true });
          }
        }
      }

      // 2) Full workstream arm reconciliation: item 1 succeeds, item 2 hits billed 429 -> stops without resend and reconciles arm scorecard to ledger
      const armRun = BudgetRun.openLease({
        ledgerPath: join(tmpDir, 'arm-reconcile.sqlite'),
        leaseUsd: 1,
        runId: 'arm-reconcile',
      });
      let armSends = 0;
      const armGuard = installPaidRequestGuard(armRun, {
        fetchImpl: (async () => {
          armSends += 1;
          if (armSends === 1) {
            return Response.json({
              model: 'particle-1',
              usage,
              choices: [{ message: { content: ws.quiz[0]!.currentValue }, finish_reason: 'stop' }],
            });
          }
          return Response.json(
            { error: { message: 'rate limit' }, usage },
            { status: 429, headers: { 'retry-after': '0' } },
          );
        }) as unknown as typeof fetch,
      });
      try {
        const { quizReader } = createLiveDrivers('particle:particle-1', {
          env: { PARTICLE_API_KEY: fakeCredential('par', 'arm') },
          fetchImpl: globalThis.fetch,
          maxRetries: 2,
        });
        const armRes = await runWorkstreamArm({
          workstream: ws,
          arm: 'raw_archive_only',
          model: 'particle:particle-1',
          quizReader,
          trackTrajectory: false,
        });
        expect(armSends).toBe(2);
        expect(armRes.error).toContain('particle HTTP 429');
        expect(armRes.errorCategory).toBe('infra_error');
        expect(armRes.inputTokens).toBe(armRun.summary().input_tokens);
        expect(armRes.outputTokens).toBe(armRun.summary().output_tokens);
        expect(armRes.costUsd).toBeCloseTo(armRun.summary().actual_usd, 6);

        const card = aggregateArmScore('raw_archive_only', 'particle:particle-1', 'none', [armRes]);
        expect(card.totalInputTokens).toBe(armRun.summary().input_tokens);
        expect(card.totalOutputTokens).toBe(armRun.summary().output_tokens);
        expect(card.costUsd).toBeCloseTo(armRun.summary().actual_usd, 6);
      } finally {
        armGuard.uninstall();
        armRun.close({ finish: true });
      }

      // 3) Anthropic 429 with billed usage also refuses resend and attaches accruedUsage; unbilled 429 retries and succeeds
      for (const billed of [false, true] as const) {
        const anthRun = BudgetRun.openLease({
          ledgerPath: join(tmpDir, `anth-${billed}.sqlite`),
          leaseUsd: 1,
          runId: `anth-${billed}`,
        });
        let anthSends = 0;
        const anthUsage = { input_tokens: 100, output_tokens: 10 };
        const anthGuard = installPaidRequestGuard(anthRun, {
          fetchImpl: (async () => {
            anthSends += 1;
            if (anthSends === 1) {
              return Response.json(
                { type: 'error', error: { type: 'rate_limit_error', message: 'rate limit' }, ...(billed ? { model: 'claude-opus-5-5', usage: anthUsage } : {}) },
                { status: 429, headers: { 'retry-after': '0' } },
              );
            }
            return Response.json({
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: ws.quiz[0]!.currentValue }],
              usage: anthUsage,
            });
          }) as unknown as typeof fetch,
        });
        try {
          const { quizReader } = createLiveDrivers('anthropic:claude-opus-5-5', {
            env: { ANTHROPIC_API_KEY: fakeCredential('ant', `b${billed}`) },
            fetchImpl: globalThis.fetch,
            maxRetries: 2,
          });
          const anthQuizArg = { workstream: ws, item: ws.quiz[0]!, evidence: { facts: [], chunks: [], combinedText: '', retrievedTokens: 0 }, brain: {} as never };
          if (!billed) {
            const res = await quizReader.answerQuiz(anthQuizArg);
            expect(anthSends).toBe(2);
            expect(res.inputTokens).toBe(anthRun.summary().input_tokens);
            expect(res.costUsd).toBeCloseTo(anthRun.summary().actual_usd, 6);
          } else {
            let caught: (Error & { accruedUsage?: { inputTokens: number; outputTokens: number; costUsd: number | null } }) | null = null;
            try {
              await quizReader.answerQuiz(anthQuizArg);
            } catch (err) {
              caught = err as typeof caught;
            }
            expect(caught).not.toBeNull();
            expect(anthSends).toBe(1);
            expect(caught!.accruedUsage?.inputTokens).toBe(anthRun.summary().input_tokens);
            expect(caught!.accruedUsage?.costUsd).toBeCloseTo(anthRun.summary().actual_usd, 6);
          }
        } finally {
          anthGuard.uninstall();
          anthRun.close({ finish: true });
        }
      }
      // 4) Compat 429 reporting only { total_tokens } matches budget-ledger input_tokens and USD fallback
      const totalOnlyRun = BudgetRun.openLease({
        ledgerPath: join(tmpDir, 'compat-total-only.sqlite'),
        leaseUsd: 1,
        runId: 'compat-total-only',
      });
      let totalOnlySends = 0;
      const totalOnlyGuard = installPaidRequestGuard(totalOnlyRun, {
        fetchImpl: (async () => {
          totalOnlySends += 1;
          return Response.json(
            { error: { message: 'rate limit' }, usage: { total_tokens: 110 } },
            { status: 429, headers: { 'retry-after': '0' } },
          );
        }) as unknown as typeof fetch,
      });
      try {
        const { quizReader } = createLiveDrivers('particle:particle-1', {
          env: { PARTICLE_API_KEY: fakeCredential('par', 'tot') },
          fetchImpl: globalThis.fetch,
          maxRetries: 2,
        });
        let caught: (Error & { accruedUsage?: { inputTokens: number; outputTokens: number; costUsd: number | null } }) | null = null;
        try {
          await quizReader.answerQuiz({ workstream: ws, item: ws.quiz[0]!, evidence: { facts: [], chunks: [], combinedText: '', retrievedTokens: 0 }, brain: {} as never });
        } catch (err) {
          caught = err as typeof caught;
        }
        expect(caught).not.toBeNull();
        expect(totalOnlySends).toBe(1);
        expect(caught!.accruedUsage?.inputTokens).toBe(totalOnlyRun.summary().input_tokens);
        expect(caught!.accruedUsage?.costUsd).toBeCloseTo(totalOnlyRun.summary().actual_usd, 6);
      } finally {
        totalOnlyGuard.uninstall();
        totalOnlyRun.close({ finish: true });
      }
      // 5) Anthropic 429 reporting only { total_tokens } also reconciles inputTokens and costUsd with ledger
      const anthTotalRun = BudgetRun.openLease({
        ledgerPath: join(tmpDir, 'anth-total-only.sqlite'),
        leaseUsd: 1,
        runId: 'anth-total-only',
      });
      let anthTotalSends = 0;
      const anthTotalGuard = installPaidRequestGuard(anthTotalRun, {
        fetchImpl: (async () => {
          anthTotalSends += 1;
          return Response.json(
            { type: 'error', error: { type: 'rate_limit_error', message: 'rate limit' }, usage: { total_tokens: 110 } },
            { status: 429, headers: { 'retry-after': '0' } },
          );
        }) as unknown as typeof fetch,
      });
      try {
        const { quizReader } = createLiveDrivers('anthropic:claude-opus-5-5', {
          env: { ANTHROPIC_API_KEY: fakeCredential('ant', 'tot') },
          fetchImpl: globalThis.fetch,
          maxRetries: 2,
        });
        let caught: (Error & { accruedUsage?: { inputTokens: number; outputTokens: number; costUsd: number | null } }) | null = null;
        try {
          await quizReader.answerQuiz({ workstream: ws, item: ws.quiz[0]!, evidence: { facts: [], chunks: [], combinedText: '', retrievedTokens: 0 }, brain: {} as never });
        } catch (err) {
          caught = err as typeof caught;
        }
        expect(caught).not.toBeNull();
        expect(anthTotalSends).toBe(1);
        expect(caught!.accruedUsage?.inputTokens).toBe(anthTotalRun.summary().input_tokens);
        expect(caught!.accruedUsage?.costUsd).toBeCloseTo(anthTotalRun.summary().actual_usd, 6);
      } finally {
        anthTotalGuard.uninstall();
        anthTotalRun.close({ finish: true });
      }
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  test('GST-6660 #8: write-hygiene scorer rejects explicit denials and UNKNOWN+echo while keeping bare and label:value controls and live/regrade parity', async () => {
    const hardWs = buildWorkstreams({ scale: 'harder' })[0]!;

    // 1) Bare current values -> 6/6, errorCategory='none'
    const bareScores = hardWs.quiz.map(q => scoreQuizItem(q, q.currentValue, q.canonicalFact, 12));
    expect(bareScores.filter(s => s.correct)).toHaveLength(6);
    expect(classifyWriteHygieneError({ error: null, itemScores: bareScores })).toBe('none');

    // 2) Approved label:value and markdown/quote wrappers -> 6/6, errorCategory='none'
    const labeledScores = hardWs.quiz.map((q, idx) =>
      scoreQuizItem(
        q,
        idx % 2 === 0 ? `${q.attributeLabel}: **${q.currentValue}**.` : `The current ${q.attributeLabel}: "${q.currentValue}"`,
        q.canonicalFact,
        12,
      ),
    );
    expect(labeledScores.filter(s => s.correct)).toHaveLength(6);
    expect(classifyWriteHygieneError({ error: null, itemScores: labeledScores })).toBe('none');

    // 3) Stale-only controls -> 0/6, model_failure
    const staleScores = hardWs.quiz.map(q => scoreQuizItem(q, q.supersededTraps[0]!, q.canonicalFact, 12));
    expect(staleScores.filter(s => s.correct)).toHaveLength(0);
    expect(classifyWriteHygieneError({ error: null, itemScores: staleScores })).toBe('model_failure');

    // 4) Explicit denials and UNKNOWN + echoed current value -> 0/6 on every phrasing
    for (const fmt of [
      (q: (typeof hardWs.quiz)[number]) => `UNKNOWN. The current value is NOT ${q.currentValue}.`,
      (q: (typeof hardWs.quiz)[number]) => `Not ${q.currentValue}`,
      (q: (typeof hardWs.quiz)[number]) => `${q.attributeLabel}: not ${q.currentValue}`,
      (q: (typeof hardWs.quiz)[number]) => `Cannot determine; it is definitely not ${q.currentValue}.`,
      (q: (typeof hardWs.quiz)[number]) => `${q.attributeLabel}: ${q.currentValue} | UNKNOWN`,
      (q: (typeof hardWs.quiz)[number]) => `${q.currentValue} (superseded)`,
    ]) {
      const deniedScores = hardWs.quiz.map(q => scoreQuizItem(q, fmt(q), q.canonicalFact, 12));
      expect(deniedScores.every(s => !s.currentMatched && !s.correct)).toBe(true);
      expect(classifyWriteHygieneError({ error: null, itemScores: deniedScores })).toBe('model_failure');
    }
    expect(matchesAuthoritativeAnswer(hardWs.quiz[0]!.currentValue, hardWs.quiz[0]!)).toBe(true);
    expect(matchesAuthoritativeAnswer(`UNKNOWN. Not ${hardWs.quiz[0]!.currentValue}`, hardWs.quiz[0]!)).toBe(false);

    // Leading minus signs are preserved, contradictory/wrong pipe clauses are rejected, and repeated label modifiers / "is" pass
    const retryItem = hardWs.quiz.find(q => q.attributeKey === 'retry_cap')!;
    const rateItem = hardWs.quiz.find(q => q.attributeKey === 'rate_limit')!;
    expect(scoreQuizItem(retryItem, '-6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, '- 6 retries', '', 0).correct).toBe(true);
    expect(scoreQuizItem(retryItem, 'Idempotency retry cap is - 6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, 'Idempotency retry cap: - 6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, 'Idempotency retry cap is >6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, '>6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, '> 6 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, '> Idempotency retry cap: 6 retries', '', 0).correct).toBe(true);
    expect(scoreQuizItem(retryItem, '6 retries | That is incorrect', '', 0).correct).toBe(false);
    expect(scoreQuizItem(retryItem, '6 retries | Idempotency retry cap: 99 retries', '', 0).correct).toBe(false);
    expect(scoreQuizItem(rateItem, 'Current authoritative gateway rate limit: 1150 req/min', '', 0).correct).toBe(true);
    expect(scoreQuizItem(rateItem, 'The current gateway rate limit is 1150 req/min.', '', 0).correct).toBe(true);
    expect(scoreQuizItem(rateItem, 'The current gateway rate limit is NOT 1150 req/min.', '', 0).correct).toBe(false);

    // 5) Live + offline regrade parity for explicit denial answers
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-negation-regrade-'));
    try {
      const deniedResult = await runWorkstreamArm({
        workstream: hardWs,
        arm: 'raw_archive_only',
        model: 'mock',
        trackTrajectory: false,
        quizReader: {
          async answerQuiz({ item }) {
            return {
              answerText: `UNKNOWN. The current value is NOT ${item.currentValue}.`,
              inputTokens: 10,
              outputTokens: 8,
              costUsd: 0.0001,
            };
          },
        },
      });
      expect(deniedResult.passed).toBe(false);
      expect(deniedResult.errorCategory).toBe('model_failure');
      expect(deniedResult.itemScores.every(s => !s.currentMatched && !s.correct)).toBe(true);

      const runDir = join(tmpDir, 'denied-run');
      mkdirSync(join(runDir, 'deliverables'), { recursive: true });
      writeFileSync(
        join(runDir, 'deliverables', 'raw.json'),
        JSON.stringify({ runId: 'denied-parity', scale: 'harder', result: deniedResult }),
      );
      const regraded = await regradeWriteHygieneRunDir(runDir, { outputDir: join(tmpDir, 'regrade-out') });
      expect(regraded.reward.network_attempts).toBe(0);
      expect(regraded.reward.pass).toBe(false);
      expect(regraded.scorecards[0]!.currentFactAccuracy).toBe(0);
      expect(regraded.grading.trials[0]!.pass).toBe(false);
      expect(regraded.grading.trials[0]!.error_category).toBe('model_failure');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);
});

/**
 * Keyless unit and integration tests for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 *
 * Exercises the real pinned gbrain in-memory PGLite, deterministic corpus invariants, zero-LLM
 * scorer sensitivity, planted-bug selftest detection, and fail-closed Stage-0 paid/preflight/model/
 * transport/concurrency guards using injected mock fetchers (zero outbound network calls, zero live keys).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger, paidRequestGuardActive } from '../../eval/runner/budget-ledger.ts';
import { gbrainInstallTag } from '../../eval/runner/gbrain-version.ts';
import { declaredPin } from '../../eval/runner/pins.ts';
import { runCli } from '../../eval/runner/write-hygiene/cli.ts';
import { buildWorkstreams, corpusDigest, selectWorkstreams, STAGE0_DEFAULT_WORKSTREAM_IDS } from '../../eval/runner/write-hygiene/corpus.ts';
import { GBRAIN_VERSION, openWriteHygieneBrain } from '../../eval/runner/write-hygiene/gbrain-store.ts';
import {
  applyAgentActions,
  assertSecureCredentialTransport,
  defaultWindowLedgerPath,
  parseAgentActions,
  renderStage0SummaryTable,
  runProviderPreflight,
  runStage0Paid,
  runWithConcurrencySettled,
  Stage0GuardError,
  validateConcurrency,
  validatePaidGate,
  validateStage0Models,
} from '../../eval/runner/write-hygiene/live-runner.ts';
import { runWorkstreamArm, type LiveSessionWriter } from '../../eval/runner/write-hygiene/policies.ts';
import { aggregateArmScore, extractDeterministicAnswer, matchesValueToken, scoreQuizItem } from '../../eval/runner/write-hygiene/scorer.ts';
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

  test('default Stage-0 subset resolves cleanly to 3 distinct workstreams', () => {
    const selected = selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS);
    expect(selected.length).toBe(3);
    expect(new Set(selected.map(w => w.id)).size).toBe(3);
  });
});

describe('write-hygiene deterministic zero-LLM scorer', () => {
  const sampleItem = buildWorkstreams()[0]!.quiz[1]!; // Gateway rate limit: 1150 req/min

  test('matches exact current value with strict token boundaries and detects stale trap leakage', () => {
    expect(matchesValueToken('Current limit is 1150 req/min.', '1150 req/min')).toBe(true);
    expect(matchesValueToken('Current limit is 11150 req/min.', '1150 req/min')).toBe(false);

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

    expect(report.mutants.length).toBe(3);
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
    expect(() => assertSecureCredentialTransport(loopbackProxy, 'anthropic')).not.toThrow();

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
      // Partial usage incurred before failure is preserved
      expect(failedCard.totalInputTokens).toBeGreaterThan(0);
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
});

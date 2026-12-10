/**
 * Keyless unit and integration tests for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 *
 * Exercises real gbrain v0.60.829.0 in-memory PGLite, deterministic corpus invariants, zero-LLM
 * scorer sensitivity, planted-bug selftest detection, and fail-closed Stage-0 paid/preflight/model
 * guards using injected mock fetchers (zero outbound network calls, zero live API keys).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { buildWorkstreams, corpusDigest, selectWorkstreams, STAGE0_DEFAULT_WORKSTREAM_IDS } from '../../eval/runner/write-hygiene/corpus.ts';
import { runCli } from '../../eval/runner/write-hygiene/cli.ts';
import { GBRAIN_VERSION, openWriteHygieneBrain } from '../../eval/runner/write-hygiene/gbrain-store.ts';
import {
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
import { runWorkstreamArm } from '../../eval/runner/write-hygiene/policies.ts';
import { aggregateArmScore, matchesValueToken, scoreQuizItem } from '../../eval/runner/write-hygiene/scorer.ts';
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
  const sampleItem = buildWorkstreams()[0]!.quiz[1]!; // Gateway rate limit: 1150 req/min, traps 450/300/720 req/min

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
});

describe('write-hygiene real gbrain PGLite integration & planted-bug selftest', () => {
  test('exercises real gbrain v0.60.829.0 PGLite put_page, edit_page, remember, forget, recall, and search keylessly', async () => {
    expect(GBRAIN_VERSION).toBe('0.60.829.0');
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
  });

  test('keyless --selftest verifies all 10 workstreams across 3 arms and detects all 3 planted mutants', async () => {
    const report = await runSelftest();
    expect(report.ok).toBe(true);
    expect(report.gbrainVersion).toBe('0.60.829.0');
    expect(report.workstreamsCount).toBe(10);
    expect(report.totalQuizItemsPerArm).toBe(60);

    for (const arm of WRITE_POLICY_ARMS) {
      expect(report.arms[arm].workstreamsRun).toBe(10);
      expect(report.arms[arm].totalQuizItems).toBe(60);
      expect(report.arms[arm].costUsd).toBeNull();
    }

    expect(report.arms.compile_on_close.currentFactAccuracy).toBeGreaterThanOrEqual(0.95);
    expect(report.arms.compile_on_close.staleClaimLeakageRate).toBe(0);
    expect(report.arms.unconstrained_writes.staleClaimLeakageRate).toBeGreaterThan(0.8);
    expect(report.arms.compile_on_close.pageBloatRatio).toBeLessThan(report.arms.unconstrained_writes.pageBloatRatio);

    expect(report.mutants.length).toBe(3);
    for (const m of report.mutants) {
      expect(m.detected).toBe(true);
    }
    expect(report.arms.compile_on_close.meanRetrievedTokensPerQuery).toBeLessThan(
      report.arms.unconstrained_writes.meanRetrievedTokensPerQuery,
    );
    for (const c of report.checks) {
      expect(c.pass).toBe(true);
    }
  }, 180_000);
});

describe('write-hygiene Stage-0 paid guards, model allowlist, preflight, and concurrency', () => {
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

  test('refuses paid Stage-0 execution without --allow-paid, --paid-window, and positive --budget-usd', async () => {
    expect(() => validatePaidGate({ allowPaid: false, paidWindowToken: 'GBEV-PW-01', budgetUsd: 10 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindowToken: null, budgetUsd: 10 })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindowToken: 'GBEV-PW-01', budgetUsd: null })).toThrow(Stage0GuardError);
    expect(() => validatePaidGate({ allowPaid: true, paidWindowToken: 'GBEV-PW-01', budgetUsd: 10 })).not.toThrow();

    const cliRefused = await runCli(['--stage0', '--budget-usd', '10'], {});
    expect(cliRefused.exitCode).toBe(1);
    expect(cliRefused.stderr).toContain('PAID_OPT_IN_REQUIRED');

    const cliMissingWindow = await runCli(['--stage0', '--allow-paid', '--budget-usd', '10'], {});
    expect(cliMissingWindow.exitCode).toBe(1);
    expect(cliMissingWindow.stderr).toContain('PAID_WINDOW_REQUIRED');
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

  test('mocked Stage-0 paid loop exercises BudgetRun, preflight, tool actions, and summary table without real network calls', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'write-hygiene-stage0-mock-'));
    const ws0 = buildWorkstreams()[0]!;
    const answersByAttr = new Map(ws0.quiz.map(q => [q.question, q.currentValue]));
    let fetchCalls = 0;

    const ledgerPath = join(tmpDir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 100, reason: 'write-hygiene keyless mock test', log: () => {} });
    try {
      const receipt = await runStage0Paid({
        models: ['anthropic:claude-opus-5-5', 'particle:particle-1'],
        arms: ['raw_archive_only', 'compile_on_close'],
        workstreamIds: [ws0.id],
        concurrency: 2,
        allowPaid: true,
        paidWindowToken: 'GBEV-PW-MOCK-TEST',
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
          if (userMsg.includes('New session transcript:')) {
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

      expect(receipt.preflight.length).toBe(2);
      expect(receipt.scorecards.length).toBe(4);
      expect(receipt.models).toEqual(['anthropic:claude-opus-5-5', 'particle:particle-1']);
      const compileParticle = receipt.scorecards.find(s => s.model === 'particle:particle-1' && s.arm === 'compile_on_close')!;
      expect(compileParticle.writeActivationRate).toBe(1);
      expect(compileParticle.currentFactAccuracy).toBe(1);
      expect(compileParticle.costPerCorrectAnswer).not.toBeNull();

      expect(receipt.cost.usd).toBeGreaterThan(0);
      expect(receipt.cost.input_tokens).toBeGreaterThan(0);
      expect(receipt.cost.output_tokens).toBeGreaterThan(0);

      const table = renderStage0SummaryTable(receipt.scorecards);
      expect(table).toContain('anthropic:claude-opus-5-5');
      expect(table).toContain('particle:particle-1');
      expect(table).toContain('Cost per Correct');
    } finally {
      closeLedgers();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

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
  });
});

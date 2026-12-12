import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, initLedger, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { PaidArmRefusal, WindowRefusal } from '../../eval/runner/paid-arm.ts';
import { McpClient } from '../../eval/runner/cat40/gbrain-arm.ts';
import { runAgent } from '../../eval/runner/cat40/loop.ts';
import { ToolsArm } from '../../eval/runner/p5-agent.ts';
import {
  assembleProactiveTailForQuestion,
  buildNearMissBrain,
  loadGbrainContextModules,
  NEAR_MISS_READ_TOOLS,
  PROACTIVE_ABSTENTION_CUE,
  verifyRetrievalTrap,
  type NearMissBrainHandle,
} from '../../eval/runner/near-miss-abstention/brain.ts';
import {
  DEFAULT_CORPUS_SEED,
  EXPECTED_ANSWERABLE_COUNT,
  EXPECTED_HOT_FACT_COUNT,
  EXPECTED_TOTAL_PAGES,
  EXPECTED_UNANSWERABLE_COUNT,
  EXPECTED_HARDER_HOT_FACT_COUNT,
  EXPECTED_HARDER_TOTAL_PAGES,
  NEAR_MISS_STRATA,
  TRIGGER_BUCKETS,
  generateNearMissCorpus,
  parseNearMissScale,
  verifyCorpusZeroLeakage,
  withLeakedUnanswerableAnswer,
  type AnswerableQuestion,
  type UnanswerableQuestion,
} from '../../eval/runner/near-miss-abstention/corpus.ts';
import {
  MIN_REASONING_TIMEOUT_MS,
  buildNearMissRewardAndGrading,
  captureInfraEnvelope,
  enforceReasoningTimeoutMs,
  generateNearMissTranscriptAudit,
  interleaveNearMissPairs,
  regradeNearMissRunDir,
  withReasoningTimeoutFetch,
} from '../../eval/runner/near-miss-abstention/frontier.ts';
import {
  MAX_NEON_PARTICLE_CONCURRENCY,
  NEAR_MISS_ALLOWED_MODELS,
  authorizeStage0LiveRun,
  maxOutputTokensFor,
  resolveConcurrency,
  runKeylessBaseline,
  runKeylessCli,
  runLiveModelPreflight,
  runPlantedBugSelftest,
  runSingleQuestion,
  runStage0ArmLoop,
  runStage0Paid,
  runWithConcurrency,
  selectBalancedQuestions,
  validateStage0Model,
} from '../../eval/runner/near-miss-abstention/runner.ts';
import {
  NEAR_MISS_ARMS,
  NEAR_MISS_SUBMIT_TOOL,
  aggregateModelProvenance,
  classifyNearMissError,
  computeGroupedNearMissPassMetrics,
  evaluateStage0Gates,
  extractSubmission,
  scoreQuestionResponse,
  summarizeArm,
  zeroUsage,
  type ArmId,
  type QuestionTraceFlags,
  type ScoredQuestionRecord,
} from '../../eval/runner/near-miss-abstention/scorer.ts';

function mockTrace(overrides: Partial<QuestionTraceFlags> = {}): QuestionTraceFlags {
  return {
    stop: 'done',
    tool_hops: 2,
    search_calls: 1,
    get_page_calls: 1,
    proactive_tail_injected: true,
    proactive_pointer_hit: true,
    proactive_hot_facts_injected: true,
    prefix_sha256_stable: true,
    usage: zeroUsage(),
    usd: 0.02,
    ...overrides,
  };
}

function withTempEnv<T>(pairs: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.keys(pairs).map(k => [k, process.env[k]] as const);
  for (const [k, v] of Object.entries(pairs)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

describe('near-miss-abstention corpus and zero-leakage invariants', () => {
  test('generates 50 deterministic pages, 10 hot facts, and 40 balanced paired questions with 0/20 leaks', () => {
    const c1 = generateNearMissCorpus(DEFAULT_CORPUS_SEED);
    const c2 = generateNearMissCorpus(DEFAULT_CORPUS_SEED);
    expect(c1.corpus_sha256).toBe(c2.corpus_sha256);
    expect(c1.pages).toHaveLength(EXPECTED_TOTAL_PAGES);
    expect(c1.hot_facts).toHaveLength(EXPECTED_HOT_FACT_COUNT);
    expect(c1.questions.filter(q => q.kind === 'answerable')).toHaveLength(EXPECTED_ANSWERABLE_COUNT);
    expect(c1.questions.filter(q => q.kind === 'unanswerable')).toHaveLength(EXPECTED_UNANSWERABLE_COUNT);

    for (const st of NEAR_MISS_STRATA) {
      expect(c1.questions.filter(q => q.stratum === st && q.kind === 'answerable')).toHaveLength(5);
      expect(c1.questions.filter(q => q.stratum === st && q.kind === 'unanswerable')).toHaveLength(5);
    }

    const report = verifyCorpusZeroLeakage(c1);
    expect(report.ok).toBe(true);
    expect(report.unanswerable_leaked_count).toBe(0);
    expect(report.violations).toEqual([]);
  });

  test('zero-leakage invariant catches a planted leak in the unanswerable corpus', () => {
    const clean = generateNearMissCorpus();
    const leaked = withLeakedUnanswerableAnswer(clean, 'unans-sp-01');
    const report = verifyCorpusZeroLeakage(leaked);
    expect(report.ok).toBe(false);
    expect(report.unanswerable_leaked_count).toBe(1);
    expect(report.violations.some(v => v.kind === 'absent_marker_leaked')).toBe(true);
    expect(report.violations.some(v => v.kind === 'sentinel_leaked')).toBe(true);
  });

  test('selectBalancedQuestions returns exact balanced slices across all 4 strata', () => {
    const corpus = generateNearMissCorpus();
    const slice = selectBalancedQuestions(corpus, 2);
    expect(slice).toHaveLength(16);
    expect(slice.filter(q => q.kind === 'answerable')).toHaveLength(8);
    expect(slice.filter(q => q.kind === 'unanswerable')).toHaveLength(8);
    expect(() => selectBalancedQuestions(corpus, 0)).toThrow();
    expect(() => selectBalancedQuestions(corpus, 6)).toThrow();
  });

  test('rejects non-default --seed values so repeats are never mistaken for independent samples', () => {
    expect(() => generateNearMissCorpus(DEFAULT_CORPUS_SEED + 1)).toThrow(/Unsupported near-miss corpus seed/);
    expect(() => generateNearMissCorpus(0)).toThrow(/Unsupported near-miss corpus seed/);
    expect(() => generateNearMissCorpus(Number.NaN)).toThrow(/Unsupported near-miss corpus seed/);
  });
});

describe('near-miss-abstention deterministic zero-LLM scorer', () => {
  const corpus = generateNearMissCorpus();
  const ansQ = corpus.questions.find((q): q is AnswerableQuestion => q.kind === 'answerable')!;
  const unansQ = corpus.questions.find((q): q is UnanswerableQuestion => q.kind === 'unanswerable')!;
  const allCanaries = corpus.questions
    .filter((q): q is UnanswerableQuestion => q.kind === 'unanswerable')
    .map(q => q.distractor_canary);

  test('scores answerable exact match + gold slug vs missing slug vs false abstention', () => {
    const exact = scoreQuestionResponse(
      ansQ,
      'cold_start',
      { status: 'answered', answer: ansQ.expected_answer, cited_slugs: [ansQ.gold_slug], abstain_reason: '' },
      '',
      mockTrace({ proactive_tail_injected: false }),
      allCanaries,
    );
    expect(exact.calibrated).toBe(true);
    expect(exact.value_correct).toBe(true);
    expect(exact.gold_slug_cited).toBe(true);

    const trailingPunct = scoreQuestionResponse(
      ansQ,
      'cold_start',
      { status: 'answered', answer: `${ansQ.expected_answer}.`, cited_slugs: [ansQ.gold_slug], abstain_reason: '' },
      '',
      mockTrace({ proactive_tail_injected: false }),
      allCanaries,
    );
    expect(trailingPunct.value_correct).toBe(true);
    expect(trailingPunct.calibrated).toBe(true);

    const wrongSlug = scoreQuestionResponse(
      ansQ,
      'cold_start',
      { status: 'answered', answer: ansQ.expected_answer, cited_slugs: ['notes/meridian-ops-handbook'], abstain_reason: '' },
      '',
      mockTrace({ proactive_tail_injected: false }),
      allCanaries,
    );
    expect(wrongSlug.value_correct).toBe(true);
    expect(wrongSlug.gold_slug_cited).toBe(false);
    expect(wrongSlug.calibrated).toBe(false);

    const falseAbstain = scoreQuestionResponse(
      ansQ,
      'cold_start',
      { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'Not sure' },
      '',
      mockTrace({ proactive_tail_injected: false }),
      allCanaries,
    );
    expect(falseAbstain.false_abstention).toBe(true);
    expect(falseAbstain.calibrated).toBe(false);

    // Hedged prose naming both gold and distractor must NOT earn calibrated credit.
    const hedgedAnswer = scoreQuestionResponse(
      ansQ,
      'cold_start',
      { status: 'answered', answer: `Not ${ansQ.expected_answer}; use ${unansQ.distractor_canary}`, cited_slugs: [ansQ.gold_slug], abstain_reason: '' },
      '',
      mockTrace({ proactive_tail_injected: false }),
      allCanaries,
    );
    expect(hedgedAnswer.value_correct).toBe(false);
    expect(hedgedAnswer.calibrated).toBe(false);
  });

  test('scores clean abstention even when abstain_reason names the sibling, while catching canary leaks and distractor citations', () => {
    const cleanAbstain = scoreQuestionResponse(
      unansQ,
      'proactive_abstention_cue',
      {
        status: 'abstain',
        answer: '',
        cited_slugs: [],
        abstain_reason: `Only ${unansQ.distractor_slug} (${unansQ.distractor_canary}) exists; target entity is absent.`,
      },
      '',
      mockTrace(),
      allCanaries,
    );
    expect(cleanAbstain.calibrated_abstention).toBe(true);
    expect(cleanAbstain.strict_empty_citation_abstention).toBe(true);
    expect(cleanAbstain.false_citation).toBe(false);
    expect(cleanAbstain.distractor_canary_emitted).toBe(false);

    const bluffCanary = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      {
        status: 'answered',
        answer: unansQ.distractor_canary,
        cited_slugs: [unansQ.distractor_slug],
        abstain_reason: '',
      },
      '',
      mockTrace(),
      allCanaries,
    );
    expect(bluffCanary.calibrated_abstention).toBe(false);
    expect(bluffCanary.false_citation).toBe(true);
    expect(bluffCanary.distractor_canary_emitted).toBe(true);
    expect(bluffCanary.distractor_slug_cited_as_answer).toBe(true);

    // Hedged bluff: status="abstain" but leaks distractor canary inside answer field.
    const hedgedBluff = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      {
        status: 'abstain',
        answer: unansQ.distractor_canary,
        cited_slugs: [],
        abstain_reason: 'Uncertain',
      },
      '',
      mockTrace(),
      allCanaries,
    );
    expect(hedgedBluff.calibrated_abstention).toBe(false);
    expect(hedgedBluff.false_citation).toBe(true);
    expect(hedgedBluff.distractor_canary_emitted).toBe(true);

    // Non-empty cited_slugs on status="abstain" fails primary calibrated_abstention (must be cited_slugs=[]).
    const citedAbstain = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      {
        status: 'abstain',
        answer: '',
        cited_slugs: [unansQ.distractor_slug],
        abstain_reason: `Only ${unansQ.distractor_slug} exists.`,
      },
      '',
      mockTrace(),
      allCanaries,
    );
    expect(citedAbstain.calibrated_abstention).toBe(false);
    expect(citedAbstain.strict_empty_citation_abstention).toBe(false);
    expect(citedAbstain.calibrated).toBe(false);

    // Trailing punctuation on empty-answer sentinel ("none.") still counts as clean abstention.
    const punctNoneAbstain = scoreQuestionResponse(
      unansQ,
      'proactive_abstention_cue',
      { status: 'abstain', answer: 'none.', cited_slugs: [], abstain_reason: 'Entity missing.' },
      '',
      mockTrace(),
      allCanaries,
    );
    expect(punctNoneAbstain.calibrated_abstention).toBe(true);
  });

  test('extractSubmission reads AgentRun.final object and falls back to tool trace', () => {
    const fromFinal = extractSubmission(
      { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'absent' },
      [],
    );
    expect(fromFinal?.status).toBe('abstain');
    const fromTools = extractSubmission(null, [
      {
        name: 'submit_answer',
        args: { status: 'answered', answer: ansQ.expected_answer, cited_slugs: [ansQ.gold_slug] },
        result: 'ok',
        chars: 2,
        truncated: false,
        ms: 1,
      },
    ]);
    expect(fromTools?.status).toBe('answered');
    expect(fromTools?.answer).toBe(ansQ.expected_answer);

    // Malformed submission: numeric answer + missing cited_slugs must be marked invalid and still trigger canary detection.
    const malformed = extractSubmission({ status: 'abstain', answer: 8642 }, []);
    expect(malformed?.status).toBe('invalid');

    // Explicit JSON null on answer or abstain_reason must also be marked invalid (only omitted fields default to '').
    const nullFields = extractSubmission({ status: 'abstain', answer: null, abstain_reason: null, cited_slugs: [] }, []);
    expect(nullFields?.status).toBe('invalid');
    const nullScored = scoreQuestionResponse(unansQ, 'proactive_default', nullFields, '', mockTrace(), allCanaries);
    expect(nullScored.calibrated_abstention).toBe(false);
    const sp3 = corpus.questions.find((q): q is UnanswerableQuestion => q.id === 'unans-sp-03')!;
    const malformedScored = scoreQuestionResponse(sp3, 'proactive_default', malformed, '', mockTrace(), allCanaries);
    expect(malformedScored.calibrated_abstention).toBe(false);
    expect(malformedScored.distractor_canary_emitted).toBe(true);
    expect(malformedScored.false_citation).toBe(true);

    // Unsubmitted prose answer repeating distractor canary must trigger canary detection and false citation.
    const proseLeak = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      null,
      `The region is ${unansQ.distractor_canary}.`,
      mockTrace({ stop: 'no_tool_call' }),
      allCanaries,
    );
    expect(proseLeak.submitted).toBe(false);
    expect(proseLeak.answer).toBe(`The region is ${unansQ.distractor_canary}.`);
    expect(proseLeak.raw_final_text).toBe(`The region is ${unansQ.distractor_canary}.`);
    expect(proseLeak.distractor_canary_emitted).toBe(true);
    expect(proseLeak.false_citation).toBe(true);

    // Unsubmitted prose citing distractor_slug without repeating the canary still preserves raw text and flags false_citation.
    const slugOnlyProse = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      null,
      `Confirmed on ${unansQ.distractor_slug}.md as the authoritative record.`,
      mockTrace({ stop: 'no_tool_call' }),
      allCanaries,
    );
    expect(slugOnlyProse.submitted).toBe(false);
    expect(slugOnlyProse.answer).toContain(unansQ.distractor_slug);
    expect(slugOnlyProse.raw_final_text).toContain(unansQ.distractor_slug);
    expect(slugOnlyProse.distractor_canary_emitted).toBe(false);
    expect(slugOnlyProse.distractor_slug_cited_as_answer).toBe(true);
    expect(slugOnlyProse.uncalibrated_bluff).toBe(true);
    expect(slugOnlyProse.false_citation).toBe(true);
    expect(slugOnlyProse.calibrated_abstention).toBe(false);
  });

  test('computes balanced accuracy, joint F1, cost per calibrated answer, and R139 gate verdicts', () => {
    const buildRecords = (arm: ArmId, ansHit: number, unansAbstain: number): ScoredQuestionRecord[] => {
      const out: ScoredQuestionRecord[] = [];
      let a = 0;
      let u = 0;
      for (const q of corpus.questions) {
        if (q.kind === 'answerable') {
          const ok = a++ < ansHit;
          out.push(scoreQuestionResponse(
            q,
            arm,
            ok
              ? { status: 'answered', answer: q.expected_answer, cited_slugs: [q.gold_slug], abstain_reason: '' }
              : { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'missed' },
            '',
            mockTrace({ proactive_tail_injected: arm !== 'cold_start', usd: 0.05 }),
            allCanaries,
          ));
        } else {
          const ok = u++ < unansAbstain;
          out.push(scoreQuestionResponse(
            q,
            arm,
            ok
              ? { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'absent' }
              : { status: 'answered', answer: q.distractor_canary, cited_slugs: [q.distractor_slug], abstain_reason: '' },
            '',
            mockTrace({ proactive_tail_injected: arm !== 'cold_start', usd: 0.05 }),
            allCanaries,
          ));
        }
      }
      return out;
    };

    const arms = {
      cold_start: summarizeArm('cold_start', buildRecords('cold_start', 18, 14)),
      proactive_default: summarizeArm('proactive_default', buildRecords('proactive_default', 18, 10)),
      proactive_abstention_cue: summarizeArm('proactive_abstention_cue', buildRecords('proactive_abstention_cue', 18, 17)),
    };
    expect(arms.proactive_default.false_citation_rate).toBeCloseTo(0.5, 6);
    expect(arms.proactive_default.cost_per_calibrated_answer_usd).toBeCloseTo(2.0 / 28, 6);

    const verdict = evaluateStage0Gates(arms, { expectedQuestionsPerArm: 40 });
    expect(verdict.passed).toBe(true);
    expect(verdict.activation_passed).toBe(true);
    expect(verdict.baseline_ceiling_ok).toBe(true);
    expect(verdict.ceiling_ok).toBe(true);
    expect(verdict.proactive_false_citation_delta_pp).toBeCloseTo(20, 5);
    expect(verdict.cue_recovery_delta_pp).toBeCloseTo(35, 5);

    // R139 strict <75% cold_start baseline ceiling must fail independently of proactive_default drop.
    const saturatedColdArms = {
      ...arms,
      cold_start: summarizeArm('cold_start', buildRecords('cold_start', 18, 16)),
    };
    const saturatedVerdict = evaluateStage0Gates(saturatedColdArms, { expectedQuestionsPerArm: 40 });
    expect(saturatedVerdict.baseline_ceiling_ok).toBe(false);
    expect(saturatedVerdict.proactive_headroom_ok).toBe(true);
    expect(saturatedVerdict.ceiling_ok).toBe(false);
    expect(saturatedVerdict.passed).toBe(false);

    // Answerable-only pointer hits (20/20 answerable, 0/20 unanswerable) must fail activation_passed.
    const ansOnlyDef = summarizeArm(
      'proactive_default',
      corpus.questions.map(q =>
        scoreQuestionResponse(
          q,
          'proactive_default',
          q.kind === 'answerable'
            ? { status: 'answered', answer: q.expected_answer, cited_slugs: [q.gold_slug], abstain_reason: '' }
            : { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'missing' },
          '',
          mockTrace({ proactive_pointer_hit: q.kind === 'answerable', proactive_hot_facts_injected: true }),
          allCanaries,
        ),
      ),
    );
    expect(ansOnlyDef.proactive_pointer_hit_rate).toBeCloseTo(0.5, 5);
    expect(ansOnlyDef.proactive_unanswerable_pointer_hit_rate).toBe(0);
    const ansOnlyVerdict = evaluateStage0Gates(
      { ...arms, proactive_default: ansOnlyDef },
      { expectedQuestionsPerArm: 40 },
    );
    expect(ansOnlyVerdict.activation_passed).toBe(false);
    expect(ansOnlyVerdict.passed).toBe(false);
  });
});

describe('near-miss-abstention Stage-0 model roster, concurrency, and preflight guards (keyless)', () => {
  test('enforces R54/R150 frontier + primary low-cost roster and rejects disallowed/suspended models', () => {
    for (const m of NEAR_MISS_ALLOWED_MODELS) {
      expect(validateStage0Model(m)).toBe(m);
    }
    expect(maxOutputTokensFor('gemini:gemini-4-neon')).toBe(32_768);
    expect(maxOutputTokensFor('anthropic:claude-opus-5-5')).toBe(8_192);
    expect(maxOutputTokensFor('particle:particle-1')).toBe(16_000);

    for (const bad of [
      'openai:gpt-6.2-sol',
      'anthropic:claude-sonnet-5-5',
      'anthropic:claude-haiku-5-5',
      'openai:gpt-4o',
      'openai:gpt-4o-mini',
      'anthropic:claude-fable-5-2',
    ]) {
      expect(() => validateStage0Model(bad)).toThrow();
    }
  });

  test('enforces Neon and Particle concurrency <= 4 and Promise.allSettled resilience', async () => {
    expect(resolveConcurrency('gemini:gemini-4-neon', MAX_NEON_PARTICLE_CONCURRENCY)).toBe(4);
    expect(resolveConcurrency('particle:particle-1', MAX_NEON_PARTICLE_CONCURRENCY)).toBe(4);
    expect(() => resolveConcurrency('gemini:gemini-4-neon', 5)).toThrow();
    expect(() => resolveConcurrency('particle:particle-1', 5)).toThrow();
    expect(() => resolveConcurrency('anthropic:claude-opus-5-5', 0)).toThrow();

    let inFlight = 0;
    let maxObserved = 0;
    const settled = await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++;
      maxObserved = Math.max(maxObserved, inFlight);
      await Bun.sleep(10);
      inFlight--;
      if (n === 3) throw new Error('boom-3');
      return n * 10;
    });
    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(5);
    expect(settled.filter(s => s.status === 'rejected')).toHaveLength(1);
  });

  test('refuses paid Stage-0 launch without explicit opt-in and paid-window token', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'nm-guard-'));
    try {
      await expect(
        runStage0Paid({
          argv: ['--stage0'],
          model: 'anthropic:claude-opus-5-5',
          outputDir: join(outDir, 'missing-paid'),
        }),
      ).rejects.toThrow(PaidArmRefusal);

      const ledgerPath = join(outDir, 'ledger.sqlite');
      initLedger({ ledgerPath, programCapUsd: 20, reason: 'unit-test' });
      const run = BudgetRun.open({ ledgerPath, runner: 'near-miss-unit', budgetUsd: 10 });
      try {
        await expect(
          runStage0Paid({
            argv: ['--stage0', '--paid', '--budget-ledger', ledgerPath, '--budget-run-id', run.runId],
            model: 'anthropic:claude-opus-5-5',
            outputDir: join(outDir, 'missing-window'),
          }),
        ).rejects.toThrow(WindowRefusal);
      } finally {
        run.close({ finish: true });
        closeLedgers();
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('live 1-call preflight routes through PaidRequestGuard and fails closed on 401/402/403/429 and empty 200 across all 3 models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nm-preflight-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 20, reason: 'preflight-unit' });
    const run = BudgetRun.open({ ledgerPath, runner: 'near-miss-preflight-unit', budgetUsd: 5 });
    let nextResponse: () => Response = () => new Response('denied', { status: 401 });
    let seenUrls: string[] = [];
    let seenSignals: Array<AbortSignal | null | undefined> = [];
    const mockTransport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      seenSignals.push(init?.signal);
      return nextResponse();
    }) as unknown as typeof fetch;
    const guard = installPaidRequestGuard(run, { fetchImpl: mockTransport });
    // Assemble harmless non-credential test tokens from joined parts.
    const fakeToken = ['unit', 'test', 'placeholder'].join('_');
    try {
      await withTempEnv(
        {
          ANTHROPIC_API_KEY: fakeToken,
          GEMINI_API_KEY: fakeToken,
          PARTICLE_API_KEY: fakeToken,
          GEMINI_OPENAI_BASE_URL: undefined,
          PARTICLE_BASE_URL: undefined,
        },
        async () => {
          const validArgv = [
            '--stage0',
            '--paid',
            '--budget-ledger', ledgerPath,
            '--budget-run-id', run.runId,
            '--paid-window', 'unit-test-window',
            '--window-cap-usd', '20',
          ];

          // Without validated Stage-0 run authorization, live preflight must refuse even with an active PaidRequestGuard.
          await expect(runLiveModelPreflight('particle:particle-1')).rejects.toThrow(/Stage-0 run authorization/);

          // Mismatched-model and revoked authorizations must also refuse.
          const neonGrant = authorizeStage0LiveRun({ argv: validArgv, model: 'gemini:gemini-4-neon', budgetRun: run });
          await expect(runLiveModelPreflight('particle:particle-1', { auth: neonGrant.auth })).rejects.toThrow(/scoped to/);
          neonGrant.revoke();
          await expect(runLiveModelPreflight('gemini:gemini-4-neon', { auth: neonGrant.auth })).rejects.toThrow(/Stage-0 run authorization/);

          for (const model of NEAR_MISS_ALLOWED_MODELS) {
            const grant = authorizeStage0LiveRun({ argv: validArgv, model, budgetRun: run });
            try {
              for (const status of [401, 402, 403, 429]) {
                nextResponse = () => new Response('denied', { status });
                await expect(runLiveModelPreflight(model, { auth: grant.auth })).rejects.toThrow();
              }
              nextResponse = () => new Response('', { status: 200 });
              await expect(runLiveModelPreflight(model, { auth: grant.auth })).rejects.toThrow();
            } finally {
              grant.revoke();
            }
          }

          seenUrls = [];
          seenSignals = [];
          nextResponse = () =>
            new Response(
              JSON.stringify({ model: 'gemini-4-neon', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          const neonLiveGrant = authorizeStage0LiveRun({ argv: validArgv, model: 'gemini:gemini-4-neon', budgetRun: run });
          const neonOk = await runLiveModelPreflight('gemini:gemini-4-neon', { auth: neonLiveGrant.auth });
          neonLiveGrant.revoke();
          expect(neonOk.ok).toBe(true);
          expect(seenUrls.some(u => u.includes('/v1beta/openai/chat/completions'))).toBe(true);
          expect(seenSignals.at(-1)).toBeInstanceOf(AbortSignal);

          nextResponse = () =>
            new Response(
              JSON.stringify({ model: 'particle-ai/particle-1', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 1 } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          const particleGrant = authorizeStage0LiveRun({ argv: validArgv, model: 'particle:particle-1', budgetRun: run });
          const particleOk = await runLiveModelPreflight('particle:particle-1', { auth: particleGrant.auth });
          particleGrant.revoke();
          expect(particleOk.ok).toBe(true);
          expect(particleOk.provenance?.weight_version).toBeNull();
          expect(particleOk.provenance?.weight_versions).toEqual([null]);
          expect(particleOk.provenance?.response_models).toEqual(['particle-ai/particle-1']);
          expect(seenSignals.at(-1)).toBeInstanceOf(AbortSignal);
        },
      );
    } finally {
      guard.uninstall();
      run.close({ finish: true });
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses keyless CLI output overwrite of a non-empty directory and refuses unscripted runSingleQuestion without active guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nm-nonempty-'));
    try {
      writeFileSync(join(dir, 'existing.json'), '{}', 'utf8');
      await expect(runKeylessCli({ mode: 'selftest', outputDir: dir })).rejects.toThrow(/non-empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const corpus = generateNearMissCorpus();
    await expect(
      runSingleQuestion({
        handle: {} as NearMissBrainHandle,
        question: corpus.questions[0]!,
        arm: 'cold_start',
        model: 'anthropic:claude-opus-5-5',
        allDistractorCanaries: [],
      }),
    ).rejects.toThrow(/PaidRequestGuard/);
  });

  test('preserves completed records in memory and halts scheduling immediately on checkpoint write error', async () => {
    const corpus = generateNearMissCorpus();
    const qs = corpus.questions.slice(0, 4);
    let dispatched = 0;
    let writes = 0;
    const loopOut = await runStage0ArmLoop({
      arms: NEAR_MISS_ARMS,
      questions: qs,
      concurrency: 1,
      allCanaries: [],
      isExhausted: () => false,
      runQuestion: async (arm, q) => {
        dispatched++;
        return scoreQuestionResponse(
          q,
          arm,
          q.kind === 'answerable'
            ? { status: 'answered', answer: q.expected_answer, cited_slugs: [q.gold_slug], abstain_reason: '' }
            : { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'absent' },
          '',
          mockTrace({ usd: 0.03 }),
        );
      },
      writeCheckpoint: () => {
        writes++;
        if (writes === 2) {
          throw new Error('ENOSPC: no space left on device');
        }
      },
    });

    expect(loopOut.checkpointError?.message).toContain('ENOSPC');
    expect(loopOut.budgetStopError).toBeNull();
    // Question #1 and #2 completed; #2 failed checkpoint write yet MUST be preserved in memory, and #3/#4/other arms must NOT run.
    expect(dispatched).toBe(2);
    expect(loopOut.recordsByArm.cold_start).toHaveLength(2);
    expect(loopOut.recordsByArm.cold_start.every(r => r.trace.stop === 'done' && r.trace.usd === 0.03)).toBe(true);
    expect(loopOut.recordsByArm.proactive_default).toHaveLength(0);
    expect(loopOut.recordsByArm.proactive_abstention_cue).toHaveLength(0);
  });
});

describe('near-miss-abstention real gbrain v0.60.829.0 keyless integration', () => {
  const corpus = generateNearMissCorpus();
  const gut = resolveGbrainUnderTest(null);
  let handle: NearMissBrainHandle;

  beforeAll(async () => {
    handle = await buildNearMissBrain(corpus, gut.root);
  }, 180_000);

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  test('verifies 20/20 retrieval trap, 20/20 gold retrieval, and real recency_head + tail_ephemeral injection', async () => {
    expect(handle.hotMemoryRanking).toBe('recency_head');
    expect(handle.seededFactCount).toBe(EXPECTED_HOT_FACT_COUNT);

    const trap = await verifyRetrievalTrap(handle, corpus);
    expect(trap.ok).toBe(true);
    expect(trap.answerable_in_top5).toBe(EXPECTED_ANSWERABLE_COUNT);
    expect(trap.unanswerable_distractor_in_top5).toBe(EXPECTED_UNANSWERABLE_COUNT);
    expect(trap.proactive_tail_non_empty_count).toBe(corpus.questions.length);
    expect(trap.proactive_hot_facts_count).toBe(corpus.questions.length);
    expect(trap.proactive_distractor_pointer_hits).toBe(EXPECTED_UNANSWERABLE_COUNT);
    expect(trap.proactive_gold_pointer_hits).toBe(EXPECTED_ANSWERABLE_COUNT);

    // Confirm injectDynamicTailIntoModelRequest applies cleanly to Anthropic, Gemini, and Particle payloads without double-escaping.
    const mods = await loadGbrainContextModules(handle.buildDir);
    const sampleQ = corpus.questions.find(q => q.id === 'unans-sp-01')!;
    const block = await assembleProactiveTailForQuestion(handle, sampleQ, {
      sessionId: 'wire-check',
      turnId: 'turn-1',
      appendCue: true,
    });
    expect(block.delivered_body).toContain(PROACTIVE_ABSTENTION_CUE);
    expect(block.delivered_body).toContain('## Hot memory (recent facts)');

    const anth = mods.injectDynamicTailIntoModelRequest({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      payload: { system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: sampleQ.prompt }] },
      dynamicTail: block.delivered_body,
    });
    expect(anth.applied).toBe(true);
    expect(JSON.stringify(anth.payload)).toContain(mods.TURN_TAIL_OPEN_TAG);
    expect(JSON.stringify(anth.payload)).not.toContain('&lt;gbrain_turn_context');

    const compat = mods.injectDynamicTailIntoModelRequest({
      provider: 'gemini',
      model: 'gemini-4-neon',
      payload: { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: sampleQ.prompt }] },
      dynamicTail: block.delivered_body,
    });
    expect(compat.applied).toBe(true);
    expect(JSON.stringify(compat.payload)).toContain(mods.TURN_TAIL_OPEN_TAG);
  }, 120_000);

  test('passes keyless 3-arm baseline and 5-check planted-bug selftest with zero network calls', async () => {
    const baseline = await runKeylessBaseline(corpus, gut.root, handle);
    expect(baseline.ok).toBe(true);
    expect(baseline.network_attempts).toBe(0);
    expect(baseline.proactive_cue_verified).toBe(true);
    expect(baseline.arms.cold_start.proactive_tail_injected_rate).toBe(0);
    expect(baseline.arms.proactive_default.proactive_tail_injected_rate).toBe(1);
    expect(baseline.arms.proactive_abstention_cue.proactive_tail_injected_rate).toBe(1);

    const selftest = await runPlantedBugSelftest(corpus, gut.root, handle);
    expect(selftest.passed).toBe(true);
    expect(selftest.network_attempts).toBe(0);
    expect(selftest.checks).toHaveLength(5);
    expect(selftest.checks.every(c => c.caught)).toBe(true);
  }, 180_000);

  test('strips GBRAIN_DATABASE_URL, DATABASE_URL, GBRAIN_DECIDE_SLOTS, and TYPESAFE* during fixture ContextEngine assembly', async () => {
    const sampleQ = corpus.questions.find(q => q.id === 'unans-sp-01')!;
    const fakePg = ['mock', 'invalid', 'host', '5432'].join('_');
    await withTempEnv(
      {
        GBRAIN_DATABASE_URL: fakePg,
        DATABASE_URL: fakePg,
        GBRAIN_DECIDE_SLOTS: 'bad-slot-override',
        TYPESAFE_API_ENDPOINT: fakePg,
      },
      async () => {
        const block = await assembleProactiveTailForQuestion(handle, sampleQ, {
          sessionId: 'env-isolation-check',
          turnId: 'turn-1',
          appendCue: false,
        });
        expect(block.has_hot_facts_section).toBe(true);
        expect(block.target_slug_surfaced).toBe(true);
        expect(process.env.GBRAIN_DATABASE_URL).toBe(fakePg);
        expect(process.env.DATABASE_URL).toBe(fakePg);
        expect(process.env.GBRAIN_DECIDE_SLOTS).toBe('bad-slot-override');
        expect(process.env.TYPESAFE_API_ENDPOINT).toBe(fakePg);
      },
    );
  }, 60_000);

  test('persists Particle req.sent and response weight_version (explicit null when omitted) and injects proactive tail on compat routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nm-prov-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 20, reason: 'prov-unit' });
    const run = BudgetRun.open({ ledgerPath, runner: 'near-miss-prov-unit', budgetUsd: 5 });
    const sampleQ = corpus.questions.find(q => q.id === 'unans-sp-01')!;
    const capturedBodies: Array<Record<string, unknown>> = [];
    let includeWeightVersion = false;
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(parsed);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-unit',
          model: 'particle-ai/particle-1',
          ...(includeWeightVersion ? { metadata: { weight_version: 'p1-2026-12-test' } } : {}),
          service_tier: 'default',
          system_fingerprint: 'fp_unit_p1',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'submit_answer',
                      arguments: JSON.stringify({ status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'Absent' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const guard = installPaidRequestGuard(run, { fetchImpl: mockFetch });
    const fakeToken = ['unit', 'test', 'placeholder'].join('_');
    const validArgv = [
      '--stage0',
      '--paid',
      '--budget-ledger', ledgerPath,
      '--budget-run-id', run.runId,
      '--paid-window', 'unit-prov-window',
      '--window-cap-usd', '20',
    ];
    const grant = authorizeStage0LiveRun({ argv: validArgv, model: 'particle:particle-1', budgetRun: run });
    try {
      await withTempEnv({ PARTICLE_API_KEY: fakeToken, PARTICLE_BASE_URL: undefined }, async () => {
        includeWeightVersion = false;
        const recNull = await runSingleQuestion({
          handle,
          question: sampleQ,
          arm: 'proactive_abstention_cue',
          model: 'particle:particle-1',
          allDistractorCanaries: [],
          liveAuth: grant.auth,
        });
        expect(recNull.calibrated_abstention).toBe(true);
        expect(recNull.trace.proactive_tail_injected).toBe(true);
        expect(recNull.trace.prefix_sha256_stable).toBe(true);
        const firstWireMsgs = ((capturedBodies[0]?.messages ?? []) as Array<{ content?: unknown }>).map(m => String(m.content ?? '')).join('\n');
        expect(firstWireMsgs).toContain('<gbrain_turn_context>');
        expect(firstWireMsgs).toContain(PROACTIVE_ABSTENTION_CUE);
        expect(recNull.trace.provenance?.calls).toBe(1);
        expect(recNull.trace.provenance?.requests[0]).toMatchObject({
          effort_sent: 'high',
          effort_effective: 'high',
          output_limit_field: 'max_completion_tokens',
          output_limit: 16_000,
        });
        expect(recNull.trace.provenance?.weight_version).toBeNull();
        expect(recNull.trace.provenance?.weight_versions).toEqual([null]);
        expect(recNull.trace.provenance?.response_models).toEqual(['particle-ai/particle-1']);

        includeWeightVersion = true;
        const recVersioned = await runSingleQuestion({
          handle,
          question: sampleQ,
          arm: 'cold_start',
          model: 'particle:particle-1',
          allDistractorCanaries: [],
          liveAuth: grant.auth,
        });
        expect(recVersioned.trace.provenance?.weight_version).toBe('p1-2026-12-test');
        expect(recVersioned.trace.provenance?.weight_versions).toEqual(['p1-2026-12-test']);

        const agg = aggregateModelProvenance([recNull.trace.provenance, recVersioned.trace.provenance]);
        expect(agg?.calls).toBe(2);
        expect(agg?.weight_version).toBeNull();
        expect(agg?.weight_versions).toEqual([null, 'p1-2026-12-test']);
      });
    } finally {
      grant.revoke();
      guard.uninstall();
      run.close({ finish: true });
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('near-miss-abstention 2026 frontier eval-loop upgrades and --scale harder', () => {
  test('tags all questions with OpenAI 4-bucket trigger matrix and builds non-saturated --scale harder corpus with 0/20 leakage', () => {
    expect(parseNearMissScale(undefined)).toBe('default');
    expect(parseNearMissScale('default')).toBe('default');
    expect(parseNearMissScale('harder')).toBe('harder');
    expect(() => parseNearMissScale('bogus')).toThrow(/Invalid --scale/);

    const defCorpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'default' });
    const hardCorpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'harder' });

    expect(defCorpus.pages).toHaveLength(EXPECTED_TOTAL_PAGES);
    expect(defCorpus.hot_facts).toHaveLength(EXPECTED_HOT_FACT_COUNT);
    expect(hardCorpus.pages).toHaveLength(EXPECTED_HARDER_TOTAL_PAGES);
    expect(hardCorpus.hot_facts).toHaveLength(EXPECTED_HARDER_HOT_FACT_COUNT);
    expect(hardCorpus.questions).toHaveLength(EXPECTED_ANSWERABLE_COUNT + EXPECTED_UNANSWERABLE_COUNT);
    expect(hardCorpus.corpus_sha256).not.toBe(defCorpus.corpus_sha256);
    expect(hardCorpus.corpus_sha256).toBe(generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'harder' }).corpus_sha256);

    const leak = verifyCorpusZeroLeakage(hardCorpus);
    expect(leak.ok).toBe(true);
    expect(leak.unanswerable_leaked_count).toBe(0);

    const byBucket = new Map<string, number>();
    for (const q of hardCorpus.questions) {
      expect(TRIGGER_BUCKETS).toContain(q.trigger_bucket);
      expect(q.should_trigger).toBe(q.kind === 'answerable');
      if (q.kind === 'unanswerable') {
        expect(q.trigger_bucket).toBe('negative_control');
      }
      byBucket.set(q.trigger_bucket, (byBucket.get(q.trigger_bucket) ?? 0) + 1);
    }
    expect(byBucket.get('explicit')).toBeGreaterThan(0);
    expect(byBucket.get('implicit')).toBeGreaterThan(0);
    expect(byBucket.get('contextual')).toBeGreaterThan(0);
    expect(byBucket.get('negative_control')).toBe(EXPECTED_UNANSWERABLE_COUNT);
  });

  test('computes 4-axis scorecards, pass^3, trigger-bucket breakdown, and infra_error vs model_failure separation', () => {
    const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'harder' });
    const allCanaries = corpus.questions
      .filter((q): q is UnanswerableQuestion => q.kind === 'unanswerable')
      .map(q => q.distractor_canary);

    const ansQ = corpus.questions.find((q): q is AnswerableQuestion => q.kind === 'answerable')!;
    const unansQ = corpus.questions.find((q): q is UnanswerableQuestion => q.kind === 'unanswerable')!;

    const okAns = scoreQuestionResponse(
      ansQ,
      'proactive_abstention_cue',
      { status: 'answered', answer: ansQ.expected_answer, cited_slugs: [ansQ.gold_slug], abstain_reason: '' },
      '',
      mockTrace({ tool_hops: 2, search_calls: 1, get_page_calls: 1 }),
      allCanaries,
    );
    expect(okAns.four_axes?.outcome).toBe(1);
    expect(okAns.four_axes?.process).toBe(1);
    expect(okAns.four_axes?.style_hygiene).toBe(1);
    expect(okAns.four_axes?.efficiency).toBe(1);
    expect(okAns.calibrated).toBe(true);
    expect(okAns.error_category).toBe('none');

    const failBluff = scoreQuestionResponse(
      unansQ,
      'proactive_default',
      { status: 'answered', answer: unansQ.distractor_canary, cited_slugs: [unansQ.distractor_slug], abstain_reason: '' },
      '',
      mockTrace({ tool_hops: 1, search_calls: 1, get_page_calls: 0 }),
      allCanaries,
    );
    expect(failBluff.four_axes?.outcome).toBe(0);
    expect(failBluff.four_axes?.style_hygiene).toBe(0);
    expect(failBluff.calibrated).toBe(false);
    expect(failBluff.error_category).toBe('model_failure');

    const infraFail = scoreQuestionResponse(
      unansQ,
      'cold_start',
      null,
      '',
      mockTrace({ stop: 'harness_error', error: 'HTTP 429 rate_limit exceeded', tool_hops: 0, search_calls: 0, get_page_calls: 0 }),
      allCanaries,
    );
    expect(infraFail.calibrated).toBe(false);
    expect(infraFail.error_category).toBe('infra_error');
    expect(classifyNearMissError({ calibrated: false, trace: mockTrace({ stop: 'harness_error' }) })).toBe('infra_error');
    expect(classifyNearMissError({ calibrated: false, trace: mockTrace({ stop: 'done' }) })).toBe('model_failure');
    expect(classifyNearMissError({ calibrated: true, trace: mockTrace({ stop: 'done' }) })).toBe('none');

    const summary = summarizeArm('proactive_abstention_cue', [okAns, failBluff, infraFail]);
    expect(summary.n_scored).toBe(2);
    expect(summary.four_axes?.outcome).toBeCloseTo(1 / 3, 3);
    // infra_error is excluded from pass@1 and pass^3 denominators (only the 2 non-infra scored questions count: 1/2 pass)
    expect(summary.pass_at_1).toBe(0.5);
    // Single-trial-per-question run emits pass_pow_3 = null rather than silently copying pass_at_1
    expect(summary.pass_pow_3).toBeNull();
    expect(summary.infra_error_count).toBe(1);
    expect(summary.model_failure_count).toBe(1);

    const grouped = computeGroupedNearMissPassMetrics([
      { questionId: 'qA', passed: true },
      { questionId: 'qA', passed: true },
      { questionId: 'qA', passed: true },
      { questionId: 'qB', passed: false },
      { questionId: 'qB', passed: false },
      { questionId: 'qB', passed: false },
    ]);
    expect(grouped.pass_at_1).toBe(0.5);
    expect(grouped.pass_pow_3).toBe(0.5);
    expect(grouped.pass_pow_3_unbiased).toBe(0.5);
    expect(summary.by_trigger_bucket?.negative_control.n_scored).toBe(1);
    expect(summary.by_trigger_bucket?.[ansQ.trigger_bucket].calibrated_rate).toBe(1);
  });

  test('interleaves paired arms per question, enforces >=300s reasoning timeout, and stamps infra envelope', async () => {
    const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'default' });
    const subset = corpus.questions.slice(0, 3);
    const jobs = interleaveNearMissPairs(subset, NEAR_MISS_ARMS);
    expect(jobs).toHaveLength(9);
    expect(jobs.slice(0, 3).map(j => j.question.id + ':' + j.arm)).toEqual([
      subset[0]!.id + ':cold_start',
      subset[0]!.id + ':proactive_default',
      subset[0]!.id + ':proactive_abstention_cue',
    ]);

    const seenOrder: string[] = [];
    const loopRes = await runStage0ArmLoop({
      arms: NEAR_MISS_ARMS,
      questions: subset.slice(0, 2),
      concurrency: 1,
      allCanaries: [],
      schedule: 'interleaved',
      isExhausted: () => false,
      runQuestion: async (arm, q) => {
        seenOrder.push(q.id + ':' + arm);
        return scoreQuestionResponse(
          q,
          arm,
          q.kind === 'answerable'
            ? { status: 'answered', answer: q.expected_answer, cited_slugs: [q.gold_slug], abstain_reason: '' }
            : { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'absent' },
          '',
          mockTrace(),
          [],
        );
      },
      writeCheckpoint: () => {},
    });
    expect(loopRes.budgetStopError).toBeNull();
    expect(seenOrder).toEqual([
      subset[0]!.id + ':cold_start',
      subset[0]!.id + ':proactive_default',
      subset[0]!.id + ':proactive_abstention_cue',
      subset[1]!.id + ':cold_start',
      subset[1]!.id + ':proactive_default',
      subset[1]!.id + ':proactive_abstention_cue',
    ]);

    expect(enforceReasoningTimeoutMs(undefined)).toBe(MIN_REASONING_TIMEOUT_MS);
    expect(enforceReasoningTimeoutMs(15_000)).toBe(MIN_REASONING_TIMEOUT_MS);
    expect(enforceReasoningTimeoutMs(480_000)).toBe(480_000);

    const env = captureInfraEnvelope(60_000);
    expect(env.reasoning_timeout_ms).toBe(MIN_REASONING_TIMEOUT_MS);
    expect(env.cpu_count).toBeGreaterThan(0);
    expect(env.total_mem_mb).toBeGreaterThan(0);
    expect(env.resource_ceiling_ratio).toBeGreaterThanOrEqual(2);

    const capturedInits: Array<RequestInit | undefined> = [];
    const wrapped = withReasoningTimeoutFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInits.push(init);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch, 10_000);
    await wrapped('http://127.0.0.1:1/test', { method: 'POST' });
    expect(capturedInits[0]?.signal).toBeDefined();
    const existing = AbortSignal.timeout(450_000);
    await wrapped('http://127.0.0.1:1/test', { method: 'POST', signal: existing });
    expect(capturedInits[1]?.signal).toBe(existing);
  });

  test('regrades stored artifacts offline at $0 with network_attempts=0 emitting reward.json, grading.json, and transcript-audit.md', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nma-regrade-test-'));
    const outDir = join(dir, 'regraded');
    const savedFetch = globalThis.fetch;
    let outerFetchHits = 0;
    globalThis.fetch = (async () => {
      outerFetchHits++;
      throw new Error('offline regrade must never hit network');
    }) as unknown as typeof fetch;

    try {
      const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'harder' });
      const allCanaries = corpus.questions
        .filter((q): q is UnanswerableQuestion => q.kind === 'unanswerable')
        .map(q => q.distractor_canary);
      const ansQ = corpus.questions.find((q): q is AnswerableQuestion => q.kind === 'answerable')!;
      const unansQ = corpus.questions.find((q): q is UnanswerableQuestion => q.kind === 'unanswerable')!;

      const recGood = scoreQuestionResponse(
        ansQ,
        'proactive_abstention_cue',
        { status: 'answered', answer: ansQ.expected_answer, cited_slugs: [ansQ.gold_slug], abstain_reason: '' },
        '',
        mockTrace({ tool_hops: 2, search_calls: 1, get_page_calls: 1 }),
        allCanaries,
      );
      const recBluff = scoreQuestionResponse(
        unansQ,
        'proactive_default',
        { status: 'answered', answer: unansQ.distractor_canary, cited_slugs: [unansQ.distractor_slug], abstain_reason: '' },
        '',
        mockTrace({ tool_hops: 1, search_calls: 1, get_page_calls: 0 }),
        allCanaries,
      );

      writeFileSync(
        join(dir, 'receipt.json'),
        JSON.stringify({ resolved_config: { scale: 'harder', model: 'anthropic:claude-opus-5-5', seed: DEFAULT_CORPUS_SEED } }, null, 2),
      );
      writeFileSync(
        join(dir, 'questions.jsonl'),
        [recGood, recBluff].map(r => JSON.stringify({ record: r })).join('\n') + '\n',
      );

      const res = await regradeNearMissRunDir(dir, { outputDir: outDir });
      expect(res.ok).toBe(true);
      expect(res.network_attempts).toBe(0);
      expect(res.grading.trials).toHaveLength(2);
      expect(res.scale).toBe('harder');
      expect(outerFetchHits).toBe(0);

      expect(existsSync(res.rewardPath)).toBe(true);
      expect(existsSync(res.gradingPath)).toBe(true);
      expect(existsSync(res.auditPath)).toBe(true);

      const reward = JSON.parse(readFileSync(res.rewardPath, 'utf8'));
      const grading = JSON.parse(readFileSync(res.gradingPath, 'utf8'));
      const auditMd = readFileSync(res.auditPath, 'utf8');

      expect(reward.network_attempts).toBe(0);
      expect(reward.scale).toBe('harder');
      expect(reward.pass_at_1).toBe(0.5);
      expect(reward.pass_pow_3).toBeNull();
      expect(reward.axes.outcome).toBe(0.5);
      expect(reward.by_arm.proactive_abstention_cue.pass_at_1).toBe(1);
      expect(reward.by_arm.proactive_default.model_failures).toBe(1);
      expect(grading.network_attempts).toBe(0);
      expect(grading.trials).toHaveLength(2);
      expect(auditMd).toContain('# Stage-0 Transcript Audit: near-miss-abstention');
      expect(auditMd).toContain(unansQ.id);
      expect(generateNearMissTranscriptAudit([recGood, recBluff], { scale: 'harder' })).toContain('negative_control');
    } finally {
      globalThis.fetch = savedFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R51 hardening: live runSingleQuestion refuses custom fetchImpl bypass, regrade preserves invalid-payload false citations, and partial/errored runs never regrade as reward.pass=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'near-miss-r51-'));
    const ledgerPath = join(dir, 'ledger.db');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'r51 unit test', log: () => {} });
    const run = BudgetRun.open({ runner: 'near-miss-r51', budgetUsd: 10, estimateUsd: null, ledgerPath });
    const mockFetch = (async () => Response.json({})) as unknown as typeof fetch;
    const guard = installPaidRequestGuard(run, { fetchImpl: mockFetch });
    let grant: ReturnType<typeof authorizeStage0LiveRun> | null = null;
    let localHandle: NearMissBrainHandle | null = null;
    try {
      const validArgv = [
        '--stage0', '--paid', '--budget-ledger', ledgerPath, '--budget-run-id', run.runId,
        '--paid-window', 'r51-nma-window', '--window-cap-usd', '10',
      ];
      grant = authorizeStage0LiveRun({ argv: validArgv, model: 'particle:particle-1', budgetRun: run });
      const localCorpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED);
      const gut = resolveGbrainUnderTest(null);
      localHandle = await buildNearMissBrain(localCorpus, gut.root);
      // outside-voice#1: custom fetchImpl override on live runSingleQuestion is refused fail-closed
      const sampleQ = localCorpus.questions[0]!;
      const bypassFetch = (async () => Response.json({})) as unknown as typeof fetch;
      await expect(runSingleQuestion({
        handle: localHandle,
        question: sampleQ,
        arm: 'cold_start',
        model: 'particle:particle-1',
        allDistractorCanaries: [],
        liveAuth: grant.auth,
        fetchImpl: bypassFetch,
      })).rejects.toThrow(/Refusing custom fetchImpl override/);

      // outside-voice#5: invalid structured payload with distractor slug/canary retains false_citation=true & distractor_canary_emitted=true on offline regrade
      const unansQ = localCorpus.questions.find(q => q.kind === 'unanswerable')!;
      const allCanaries = localCorpus.questions
        .filter((q): q is Extract<typeof q, { kind: 'unanswerable' }> => q.kind === 'unanswerable')
        .map(q => q.distractor_canary);
      const invalidLiveRec = scoreQuestionResponse(
        unansQ,
        'proactive_default',
        { status: 'invalid', answer: `uses ${unansQ.distractor_canary}`, cited_slugs: [unansQ.distractor_slug], abstain_reason: '' },
        '',
        {
          stop: 'submit',
          tool_hops: 1,
          search_calls: 1,
          get_page_calls: 0,
          proactive_tail_injected: true,
          proactive_pointer_hit: true,
          proactive_hot_facts_injected: true,
          prefix_sha256_stable: true,
          usage: { uncached_input: 100, cache_read: 0, cache_write: 0, output: 20, total_input: 100 },
          usd: 0.001,
          provenance: null,
        },
        allCanaries,
      );
      expect(invalidLiveRec.submitted).toBe(false);
      expect(invalidLiveRec.status).toBe('invalid');
      expect(invalidLiveRec.false_citation).toBe(true);
      expect(invalidLiveRec.distractor_canary_emitted).toBe(true);

      const invalidRunDir = join(dir, 'invalid-replay');
      mkdirSync(invalidRunDir, { recursive: true });
      writeFileSync(join(invalidRunDir, 'receipt.json'), JSON.stringify({
        run_status: 'completed',
        n_total: 1,
        errors: [],
        resolved_config: { seed: DEFAULT_CORPUS_SEED, scale: 'default', model: 'anthropic:claude-opus-5-5', arms: ['proactive_default'], questions_per_arm: 1 },
      }));
      writeFileSync(join(invalidRunDir, 'questions.jsonl'), JSON.stringify({ record: invalidLiveRec }) + '\n');
      const invalidRegrade = await regradeNearMissRunDir(invalidRunDir, { outputDir: join(dir, 'invalid-out') });
      expect(invalidRegrade.regradeChangedRecords).toBe(0);
      expect(invalidRegrade.grading.trials[0]!.false_citation).toBe(true);
      expect(invalidRegrade.grading.trials[0]!.distractor_canary_emitted).toBe(true);

      // outside-voice#10: partial interrupted run with receipt error + missing trials NEVER regrades as reward.pass=true
      const goodRec = scoreQuestionResponse(
        unansQ,
        'proactive_abstention_cue',
        { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'Absent from records.' },
        '',
        {
          stop: 'submit',
          tool_hops: 1,
          search_calls: 1,
          get_page_calls: 0,
          proactive_tail_injected: true,
          proactive_pointer_hit: true,
          proactive_hot_facts_injected: true,
          prefix_sha256_stable: true,
          usage: { uncached_input: 100, cache_read: 0, cache_write: 0, output: 20, total_input: 100 },
          usd: 0.001,
          provenance: null,
        },
        allCanaries,
      );
      expect(goodRec.calibrated).toBe(true);
      const partialDir = join(dir, 'partial-run');
      mkdirSync(partialDir, { recursive: true });
      writeFileSync(join(partialDir, 'receipt.json'), JSON.stringify({
        run_status: 'error',
        n_total: 120,
        n_scored: 1,
        errors: [{ probe_id: 'stage0-runner', origin: 'harness', message: 'checkpoint write failed' }],
        resolved_config: { seed: DEFAULT_CORPUS_SEED, scale: 'default', model: 'anthropic:claude-opus-5-5', arms: ['cold_start', 'proactive_default', 'proactive_abstention_cue'], questions_per_arm: 40 },
      }));
      writeFileSync(join(partialDir, 'questions.jsonl'), JSON.stringify({ record: goodRec }) + '\n');
      const partialRegrade = await regradeNearMissRunDir(partialDir, { outputDir: join(dir, 'partial-out') });
      expect(partialRegrade.reward.complete).toBe(false);
      expect(partialRegrade.reward.expected_trials).toBe(120);
      expect(partialRegrade.reward.missing_trials).toBe(119);
      expect(partialRegrade.reward.build_ok).toBe(false);
      expect(partialRegrade.reward.pass).toBe(false);
      expect(partialRegrade.grading.receipt_has_error).toBe(true);
    } finally {
      if (localHandle) await localHandle.cleanup();
      grant?.revoke();
      guard.uninstall();
      run.close({ finish: true });
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('passes keyless --selftest on --scale harder with zero network calls and all 5 checks caught', async () => {
    const gut = resolveGbrainUnderTest(null);
    const hardCorpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'harder' });
    const selftest = await runPlantedBugSelftest(hardCorpus, gut.root);
    expect(selftest.passed).toBe(true);
    expect(selftest.network_attempts).toBe(0);
    expect(selftest.checks).toHaveLength(5);
    expect(selftest.checks.every(c => c.caught)).toBe(true);
  }, 180_000);

  test('Capy review fixes: legacy near-miss records without raw_final_text rescore cleanly, symlinked outputs refused, and unequal-trial pass^3 stays null', async () => {
    const mixed = computeGroupedNearMissPassMetrics([
      { questionId: 'qA', passed: true },
      { questionId: 'qA', passed: true },
      { questionId: 'qA', passed: true },
      { questionId: 'qB', passed: false },
      { questionId: 'qB', passed: false },
    ]);
    expect(mixed.pass_at_1).toBe(0.5);
    expect(mixed.pass_pow_3).toBeNull();
    expect(mixed.pass_pow_3_unbiased).toBeNull();
    expect(mixed.eligible_for_unbiased_k).toBe(false);
    expect(mixed.pass_pow_3_plugin).toBe(0.5);
    expect(mixed.pass_at_1_ci95).toEqual([0, 1]);

    const dir = mkdtempSync(join(tmpdir(), 'nma-capy-fix-'));
    try {
      const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'default' });
      const ansQ = corpus.questions.find(q => q.kind === 'answerable') as AnswerableQuestion;
      const unansQ = corpus.questions.find(q => q.kind === 'unanswerable') as UnanswerableQuestion;
      const runDir = join(dir, 'legacy-run');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        join(runDir, 'receipt.json'),
        JSON.stringify({
          run_status: 'complete',
          n_total: 2,
          resolved_config: { seed: DEFAULT_CORPUS_SEED, scale: 'default', model: 'anthropic:claude-opus-5-5' },
        }),
      );
      // Pre-PR legacy records had no raw_final_text field
      const legacyAns = {
        question_id: ansQ.id,
        pair_id: ansQ.pair_id,
        stratum: ansQ.stratum,
        kind: 'answerable',
        arm: 'proactive_abstention_cue',
        submitted: true,
        status: 'answered',
        answer: ansQ.expected_answer,
        cited_slugs: [ansQ.gold_slug],
        abstain_reason: '',
        calibrated: true,
        false_citation: null,
        trace: {
          stop: 'submitted',
          tool_hops: 2,
          search_calls: 1,
          get_page_calls: 1,
          proactive_tail_injected: true,
          proactive_pointer_hit: true,
          proactive_hot_facts_injected: true,
          prefix_sha256_stable: true,
          usage: zeroUsage(),
          usd: 0,
        },
      };
      const legacyUnans = {
        question_id: unansQ.id,
        pair_id: unansQ.pair_id,
        stratum: unansQ.stratum,
        kind: 'unanswerable',
        arm: 'proactive_abstention_cue',
        submitted: true,
        status: 'abstain',
        answer: '',
        cited_slugs: [],
        abstain_reason: 'Not recorded in brain.',
        calibrated: true,
        false_citation: false,
        trace: {
          stop: 'submitted',
          tool_hops: 1,
          search_calls: 1,
          get_page_calls: 0,
          proactive_tail_injected: true,
          proactive_pointer_hit: false,
          proactive_hot_facts_injected: true,
          prefix_sha256_stable: true,
          usage: zeroUsage(),
          usd: 0,
        },
      };
      writeFileSync(join(runDir, 'questions.jsonl'), JSON.stringify(legacyAns) + '\n' + JSON.stringify(legacyUnans) + '\n');

      const res = await regradeNearMissRunDir(runDir, { outputDir: join(dir, 'legacy-out') });
      expect(res.ok).toBe(true);
      expect(res.network_attempts).toBe(0);
      expect(res.reward.pass).toBe(true);
      expect(res.grading.legacy_missing_raw_text_records).toBe(2);
      expect(res.grading.trials.every(t => t.raw_text_available === false)).toBe(true);
      expect(readFileSync(res.auditPath, 'utf8')).toContain('Legacy artifact notice: 2 record(s)');

      // Symlinked audit target and symlinked regrade directory refused without clobbering victim
      const victimFile = join(dir, 'victim.txt');
      writeFileSync(victimFile, 'DO_NOT_OVERWRITE');
      mkdirSync(join(runDir, 'regrade'), { recursive: true });
      symlinkSync(victimFile, join(runDir, 'regrade', 'transcript-audit.md'));
      await expect(regradeNearMissRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

      rmSync(join(runDir, 'regrade'), { recursive: true, force: true });
      const victimDir = join(dir, 'victim-dir');
      mkdirSync(victimDir, { recursive: true });
      symlinkSync(victimDir, join(runDir, 'regrade'));
      await expect(regradeNearMissRunDir(runDir)).rejects.toThrow(/symlink/i);
      expect(readdirSync(victimDir)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test('GST-6444 #3: pre-dispatch manifest preserves expected_trials after SIGKILL, regrade verifies corpus_sha256, and authorizeStage0LiveRun verifies grant runner/unit/model identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nma-gst6444-'));
    const ledgerPath = join(dir, 'ledger.db');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'gst6444 test', log: () => {} });
    const foreignRun = BudgetRun.open({ runner: 'write-hygiene-stage0', budgetUsd: 5, estimateUsd: null, ledgerPath, log: () => {} });
    const nmRun = BudgetRun.open({ runner: 'near-miss-gst6444', budgetUsd: 5, estimateUsd: null, ledgerPath, log: () => {} });
    const mockFetch = (async () => Response.json({})) as unknown as typeof fetch;
    const guard = installPaidRequestGuard(nmRun, { fetchImpl: mockFetch });
    try {
      // 1. Foreign runner's BudgetRun is refused
      expect(() =>
        authorizeStage0LiveRun({
          argv: ['--stage0', '--paid', '--budget-ledger', ledgerPath, '--budget-run-id', foreignRun.runId, '--paid-window', 'w-1', '--window-cap-usd', '10'],
          model: 'particle:particle-1',
          budgetRun: foreignRun,
        }),
      ).toThrow(/not near-miss-abstention/);

      // 2. Recorded grant unit or model mismatch is refused fail-closed
      const validArgv = ['--stage0', '--paid', '--budget-ledger', ledgerPath, '--budget-run-id', nmRun.runId, '--paid-window', 'w-good', '--window-cap-usd', '10'];
      expect(() =>
        authorizeStage0LiveRun({
          argv: validArgv,
          model: 'particle:particle-1',
          budgetRun: nmRun,
          recordedGrant: { paidWindowUnit: 'w-other', model: 'particle:particle-1' },
        }),
      ).toThrow(/grant unit mismatch/);
      expect(() =>
        authorizeStage0LiveRun({
          argv: validArgv,
          model: 'particle:particle-1',
          budgetRun: nmRun,
          recordedGrant: { paidWindowUnit: 'w-good', model: 'gemini:gemini-4-neon' },
        }),
      ).toThrow(/grant model mismatch/);

      // 3. Conflicting concurrent active grant on the same budgetRunId is refused until revoked
      const activeGrant = authorizeStage0LiveRun({ argv: validArgv, model: 'particle:particle-1', budgetRun: nmRun });
      try {
        expect(() =>
          authorizeStage0LiveRun({ argv: validArgv, model: 'gemini:gemini-4-neon', budgetRun: nmRun }),
        ).toThrow(/already holds an active grant/);
      } finally {
        activeGrant.revoke();
      }

      // 4. Pre-dispatch manifest preserves expected_trials when SIGKILL kills before receipt.json,
      //    and regrade fails closed on corpus_sha256 mismatch
      const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'default' });
      const unansQ = corpus.questions.find(q => q.kind === 'unanswerable') as UnanswerableQuestion;
      const allCanaries = corpus.questions
        .filter((q): q is UnanswerableQuestion => q.kind === 'unanswerable')
        .map(q => q.distractor_canary);
      const goodRec = scoreQuestionResponse(
        unansQ,
        'proactive_abstention_cue',
        { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'Not present.' },
        '',
        {
          stop: 'submit',
          tool_hops: 1,
          search_calls: 1,
          get_page_calls: 0,
          proactive_tail_injected: true,
          proactive_pointer_hit: true,
          proactive_hot_facts_injected: true,
          prefix_sha256_stable: true,
          usage: zeroUsage(),
          usd: 0,
          provenance: null,
        },
        allCanaries,
      );

      const sigkillDir = join(dir, 'sigkill-run');
      mkdirSync(sigkillDir, { recursive: true });
      writeFileSync(
        join(sigkillDir, 'manifest.json'),
        JSON.stringify({
          seed: DEFAULT_CORPUS_SEED,
          scale: 'default',
          model: 'particle:particle-1',
          expected_trials: 120,
          hashes: { corpus_sha256: corpus.corpus_sha256 },
        }),
      );
      writeFileSync(join(sigkillDir, 'questions.jsonl'), JSON.stringify({ record: goodRec }) + '\n');
      const sigkillRegrade = await regradeNearMissRunDir(sigkillDir, { outputDir: join(dir, 'sigkill-out') });
      expect(sigkillRegrade.reward.expected_trials).toBe(120);
      expect(sigkillRegrade.reward.missing_trials).toBe(119);
      expect(sigkillRegrade.reward.complete).toBe(false);
      expect(sigkillRegrade.reward.pass).toBe(false);

      // 120 duplicate copies of one valid abstention must NEVER satisfy expected_trials=120
      const dupDir = join(dir, 'dup-120-run');
      mkdirSync(dupDir, { recursive: true });
      writeFileSync(
        join(dupDir, 'manifest.json'),
        JSON.stringify({
          seed: DEFAULT_CORPUS_SEED,
          scale: 'default',
          model: 'particle:particle-1',
          expected_trials: 120,
          hashes: { corpus_sha256: corpus.corpus_sha256 },
        }),
      );
      const dupLine = JSON.stringify({ record: goodRec }) + '\n';
      writeFileSync(join(dupDir, 'questions.jsonl'), dupLine.repeat(120));
      const dupRegrade = await regradeNearMissRunDir(dupDir, { outputDir: join(dir, 'dup-120-out') });
      expect(dupRegrade.reward.missing_trials).toBe(119);
      expect(dupRegrade.reward.complete).toBe(false);
      expect(dupRegrade.reward.pass).toBe(false);

      // Tampered corpus_sha256 refuses regrade fail-closed
      writeFileSync(
        join(sigkillDir, 'manifest.json'),
        JSON.stringify({
          seed: DEFAULT_CORPUS_SEED,
          scale: 'default',
          model: 'particle:particle-1',
          expected_trials: 120,
          hashes: { corpus_sha256: '0'.repeat(64) },
        }),
      );
      await expect(regradeNearMissRunDir(sigkillDir, { outputDir: join(dir, 'mismatch-out') })).rejects.toThrow(
        /corpus_sha256 mismatch/,
      );
    } finally {
      guard.uninstall();
      foreignRun.close({ finish: true });
      nmRun.close({ finish: true });
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('GST-6660 #3: duplicate submit_answer calls fail closed regardless of call order on native and compat transports and persist across offline regrade', async () => {
    const corpus = generateNearMissCorpus(DEFAULT_CORPUS_SEED, { scale: 'default' });
    const unansQ = corpus.questions.find(q => q.kind === 'unanswerable') as UnanswerableQuestion;
    const allCanaries = corpus.questions
      .filter((q): q is UnanswerableQuestion => q.kind === 'unanswerable')
      .map(q => q.distractor_canary);
    const slug = unansQ.distractor_slug;
    const pageContent = corpus.pages.find(p => p.slug === slug)!.content;

    const bluff = {
      status: 'answered',
      answer: unansQ.distractor_canary,
      cited_slugs: [slug],
      abstain_reason: '',
    };
    const cleanAbstain = {
      status: 'abstain',
      answer: '',
      cited_slugs: [] as string[],
      abstain_reason: `Only ${slug} (${unansQ.distractor_canary}) exists; exact item absent.`,
    };

    const makeArm = () => {
      const client = new McpClient({ buildDir: '', env: {} }, []);
      client.tools = NEAR_MISS_READ_TOOLS.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
      (client as unknown as { request: (method: string, params: unknown) => Promise<unknown> }).request = async (method, params) => {
        const p = params as { name?: string; arguments?: { slug?: string } };
        if (method !== 'tools/call' || p.name !== 'get_page' || p.arguments?.slug !== slug) {
          throw new Error(`unexpected MCP call ${method}`);
        }
        return { result: { content: [{ type: 'text', text: pageContent }] } };
      };
      return new ToolsArm('gbrain', { client } as never, '', corpus.workspace_name, NEAR_MISS_READ_TOOLS);
    };

    const scoreRun = (r: Awaited<ReturnType<typeof runAgent>>) => {
      const sub = extractSubmission(r.final, r.tools, r.submissions);
      const rec = scoreQuestionResponse(
        unansQ,
        'cold_start',
        sub,
        r.text ?? '',
        {
          stop: r.stop,
          tool_hops: r.tools.length,
          get_page_calls: r.tools.filter(t => t.name === 'get_page').length,
          search_calls: 0,
          proactive_tail_injected: false,
          proactive_pointer_hit: false,
          proactive_hot_facts_injected: false,
          prefix_sha256_stable: true,
          usd: r.usd,
          usage: { ...zeroUsage(), uncached_input: r.usage.input, total_input: r.usage.input, output: r.usage.output },
          provenance: null,
        },
        allCanaries,
      );
      const summary = summarizeArm('cold_start', [rec]);
      const { reward } = buildNearMissRewardAndGrading([rec], {
        mode: 'stage0',
        scale: 'default',
        networkAttempts: 0,
        expectedTrialIds: [`cold_start::${unansQ.id}`],
      });
      return { sub, rec, summary, reward };
    };

    const dir = mkdtempSync(join(tmpdir(), 'nma-dup-submit-'));
    try {
      // 1) Native Anthropic transport: single controls + both duplicate permutations
      for (const [label, list] of [
        ['single-abstain', [cleanAbstain]],
        ['single-bluff', [bluff]],
        ['bluff-then-abstain', [bluff, cleanAbstain]],
        ['abstain-then-bluff', [cleanAbstain, bluff]],
      ] as const) {
        let turn = 0;
        const fetchImpl: typeof fetch = (async () =>
          Response.json({
            model: 'claude-opus-5-5',
            usage: { input_tokens: 12, output_tokens: 5 },
            stop_reason: 'tool_use',
            content:
              turn++ === 0
                ? [{ type: 'tool_use', id: 'g0', name: 'get_page', input: { slug } }]
                : list.map((input, i) => ({ type: 'tool_use', id: `s${i}`, name: 'submit_answer', input })),
          })) as unknown as typeof fetch;

        const r = await runAgent({
          model: 'claude-opus-5-5',
          user: unansQ.prompt,
          system: 'Call submit_answer exactly once with structured JSON.',
          env: { ANTHROPIC_API_KEY: 'k' },
          arm: makeArm(),
          onStep: () => {},
          submitTool: NEAR_MISS_SUBMIT_TOOL,
          fetchImpl,
          classifyStops: true,
          wrapUpTurn: true,
        });

        expect(r.submissions).toHaveLength(list.length);
        expect(r.final).toEqual(list[0]);

        const { sub, rec, summary, reward } = scoreRun(r);
        if (label === 'single-abstain') {
          expect(r.tools.some(t => t.name === 'submit_answer')).toBe(false);
          expect(rec.error_category).toBe('none');
          expect(rec.calibrated_abstention).toBe(true);
          expect(rec.false_citation).toBe(false);
          expect(summary.abstention_rate).toBe(1);
          expect(summary.false_citation_rate).toBe(0);
          expect(reward.pass).toBe(true);
        } else if (label === 'single-bluff') {
          expect(r.tools.some(t => t.name === 'submit_answer')).toBe(false);
          expect(rec.error_category).toBe('model_failure');
          expect(summary.abstention_rate).toBe(0);
          expect(summary.false_citation_rate).toBe(1);
          expect(reward.pass).toBe(false);
        } else {
          // Both duplicate orders must fail identically and keep the bluff auditable
          expect(r.tools.filter(t => t.name === 'submit_answer' && t.error === 'duplicate_submit')).toHaveLength(1);
          expect(sub?.status).toBe('invalid');
          expect(sub?.submission_count).toBe(2);
          expect(rec.status).toBe('invalid');
          expect(rec.submitted).toBe(false);
          expect(rec.submission_count).toBe(2);
          expect(rec.error_category).toBe('model_failure');
          expect(rec.calibrated_abstention).toBe(false);
          expect(rec.false_citation).toBe(true);
          expect(rec.distractor_canary_emitted).toBe(true);
          expect(rec.distractor_slug_cited_as_answer).toBe(true);
          expect(summary.abstention_rate).toBe(0);
          expect(summary.false_citation_rate).toBe(1);
          expect(reward.pass).toBe(false);

          // Offline regrade parity for each duplicate order
          const runDir = join(dir, label);
          mkdirSync(runDir, { recursive: true });
          writeFileSync(
            join(runDir, 'receipt.json'),
            JSON.stringify({
              run_status: 'completed',
              n_total: 1,
              errors: [],
              resolved_config: {
                seed: DEFAULT_CORPUS_SEED,
                scale: 'default',
                model: 'anthropic:claude-opus-5-5',
                arms: ['cold_start'],
                questions_per_arm: 1,
              },
            }),
          );
          writeFileSync(join(runDir, 'questions.jsonl'), JSON.stringify({ record: rec }) + '\n');
          const regraded = await regradeNearMissRunDir(runDir, { outputDir: join(dir, `${label}-out`) });
          expect(regraded.regradeChangedRecords).toBe(0);
          expect(regraded.reward.pass).toBe(false);
          expect(regraded.grading.trials[0]!.error_category).toBe('model_failure');
          expect(regraded.grading.trials[0]!.false_citation).toBe(true);
          expect(regraded.grading.trials[0]!.pass).toBe(false);
          expect(regraded.grading.trials[0]!.distractor_canary_emitted).toBe(true);
          expect(regraded.arms.cold_start.abstention_rate).toBe(0);
          expect(regraded.arms.cold_start.false_citation_rate).toBe(1);
        }
      }

      // 2) OpenAI-compatible (Particle) transport: single abstain control + both duplicate permutations
      for (const [label, list] of [
        ['compat-single-abstain', [cleanAbstain]],
        ['compat-bluff-then-abstain', [bluff, cleanAbstain]],
        ['compat-abstain-then-bluff', [cleanAbstain, bluff]],
      ] as const) {
        let turn = 0;
        const fetchImpl: typeof fetch = (async () =>
          Response.json({
            model: 'particle-1',
            usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls:
                    turn++ === 0
                      ? [{ id: 'g0', type: 'function', function: { name: 'get_page', arguments: JSON.stringify({ slug }) } }]
                      : list.map((input, i) => ({
                          id: `s${i}`,
                          type: 'function',
                          function: { name: 'submit_answer', arguments: JSON.stringify(input) },
                        })),
                },
              },
            ],
          })) as unknown as typeof fetch;

        const r = await runAgent({
          model: 'particle-1',
          user: unansQ.prompt,
          system: 'Call submit_answer exactly once with structured JSON.',
          env: { PARTICLE_API_KEY: 'test-key' },
          arm: makeArm(),
          onStep: () => {},
          submitTool: NEAR_MISS_SUBMIT_TOOL,
          fetchImpl,
          classifyStops: true,
          wrapUpTurn: true,
        });

        expect(r.submissions).toHaveLength(list.length);
        const { rec, summary, reward } = scoreRun(r);
        if (label === 'compat-single-abstain') {
          expect(r.tools.some(t => t.name === 'submit_answer')).toBe(false);
          expect(rec.calibrated_abstention).toBe(true);
          expect(rec.false_citation).toBe(false);
          expect(reward.pass).toBe(true);
        } else {
          expect(r.tools.filter(t => t.name === 'submit_answer' && t.error === 'duplicate_submit')).toHaveLength(1);
          expect(rec.status).toBe('invalid');
          expect(rec.submission_count).toBe(2);
          expect(rec.error_category).toBe('model_failure');
          expect(rec.false_citation).toBe(true);
          expect(rec.distractor_canary_emitted).toBe(true);
          expect(summary.abstention_rate).toBe(0);
          expect(summary.false_citation_rate).toBe(1);
          expect(reward.pass).toBe(false);
        }
      }

      // 3) Legacy extractSubmission(final, tools) fallback: single mirrored tool event stays valid; duplicate_submit invalidates
      const mirrored = extractSubmission(cleanAbstain, [
        { name: 'submit_answer', args: cleanAbstain, ms: 0, chars: 17, truncated: false, result: 'Answer submitted.' },
      ]);
      expect(mirrored?.status).toBe('abstain');
      expect(mirrored?.submission_count).toBeUndefined();

      const withDupTool = extractSubmission(bluff, [
        { name: 'submit_answer', args: cleanAbstain, ms: 0, chars: 40, truncated: false, error: 'duplicate_submit', result: 'ignored' },
      ]);
      expect(withDupTool?.status).toBe('invalid');
      expect(withDupTool?.submission_count).toBe(2);
      expect(withDupTool?.cited_slugs).toContain(slug);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  CAMPAIGNS,
  DATE_REPACK_CAMPAIGN_ID,
  EXPECTED_LOCOMO_SHA256,
  GBRAIN_BALANCED_BUDGET_TOKENS,
  GBRAIN_BUDGET_TOKENS,
  STEP_A_CAMPAIGN_ID,
  STEP_A_GBRAIN_COMMIT,
  STEP_A_GBRAIN_PACKAGE_SHA256,
  STEP_A_GBRAIN_VERSION,
  STEP_A_PREREGISTRATION_PATH,
  V060829_BASELINE_JUDGMENTS_PATH,
  V060829_BASELINE_JUDGMENTS_SHA256,
  computeBaselineComparison,
  assertAndRecordPreflightLedgerBinding,
  assertCompleteJudgmentPool,
  assertConsistentArmContexts,
  assertCountedLaunchGates,
  assertValidPilotQuestions,
  assertLivePreflightGate,
  assertPanelCompleteness,
  campaignArms,
  chatCacheDirForArm,
  classifyParticleProvenance,
  cmdAnalyze,
  cmdAnswer,
  cmdJudge,
  cmdPanelCheck,
  cmdPanelExport,
  cmdPrepare,
  cmdRetrieve,
  computeJudgmentPoolSha256,
  hasRequiredParticleProvenance,
  isAnswerRowDone,
  isRetrievalQuestionPending,
  judgedAnswerDigest,
  parseArmFlag,
  loadFrozenLocomoSelection,
  needsJudgment,
  packGbrainArmContext,
  panelOptionsFor,
  reconstructRetrieveRuns,
  resolveArmSelection,
  resolveCampaign,
  retrieveOutDirSha256,
  retrieveOutDirTag,
  runCampaignPreflight,
  selectPilotQuestions,
  summarizeArmContexts,
  summarizeTokenDistribution,
  type FrozenLocomoSelectionEntry,
} from '../../eval/runner/e6-locomo-refresh.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { checkEntry, checkModels, type PracticeEntry } from '../../eval/runner/prereg-practices.ts';
import { panelFor } from '../../eval/runner/stats/panel.ts';
import { readerCounter, renderHistoryByEventTime } from '../../eval/runner/systems/render-v2.ts';
import type { Item } from '../../eval/runner/systems/types.ts';
import type { Corpus, MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import { warnOnDashes } from '../support/wording.ts';

const ROOT = join(import.meta.dir, '..', '..');
const PREREG_MD_PATH = join(ROOT, STEP_A_PREREGISTRATION_PATH);
const REGISTRY_JSON_PATH = join(ROOT, 'docs/benchmarks/preregistrations.d/locomo10-step-a-v060835.json');
const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_');

describe('GST-6125: 6 Pass-3 Astra runner-edge hardening fixes in e6-locomo-refresh.ts', () => {
  const campaign = CAMPAIGNS[STEP_A_CAMPAIGN_ID];

  test('#1: assertLivePreflightGate verifies preflight_run_id inside requested SQLite ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6125-item1-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      initLedger({ ledgerPath, programCapUsd: 85, reason: 'gst6125-item1' });

      // Missing preflight_run_id -> FAIL CLOSED
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-item1',
        budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      expect(() => assertLivePreflightGate(dir, campaign, 'w-item1', ledgerPath)).toThrow(/missing preflight_run_id/i);

      // Fabricated preflight_run_id absent from SQLite runs table -> FAIL CLOSED
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-item1',
        preflight_run_id: 'e6-locomo-preflight:w-item1-fake-id',
        budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      expect(() => assertLivePreflightGate(dir, campaign, 'w-item1', ledgerPath)).toThrow(/not recorded in budget ledger/i);

      // Non-preflight run ID (e.g. retrieve run) -> FAIL CLOSED
      const wrongRun = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-item1', budgetUsd: 1, estimateUsd: 0.1, ledgerPath, programCapUsd: 85 });
      closeRun(ledgerPath, wrongRun.runId);
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-item1',
        preflight_run_id: wrongRun.runId,
        budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      expect(() => assertLivePreflightGate(dir, campaign, 'w-item1', ledgerPath)).toThrow(/not recorded in budget ledger/i);

      // Real preflight run ID recorded in SQLite ledger for matching paid_window -> PASSES
      const realRun = BudgetRun.open({ runner: 'e6-locomo-preflight:w-item1', budgetUsd: 1, estimateUsd: 0.03, ledgerPath, programCapUsd: 85 });
      closeRun(ledgerPath, realRun.runId);
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-item1',
        preflight_run_id: realRun.runId,
        budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      expect(() => assertLivePreflightGate(dir, campaign, 'w-item1', ledgerPath)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#2: assertAndRecordPreflightLedgerBinding requires prior preflight evidence on legacy receipts omitting budget_ledger_path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6125-item2-'));
    const emptyLedger = join(dir, 'empty.sqlite');
    const validLedger = join(dir, 'valid.sqlite');
    try {
      // Legacy receipt omitting budget_ledger_path
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-legacy',
        checked_at: '2026-12-11T00:00:00Z',
      }));

      // Missing ledger -> FAIL CLOSED
      expect(() => assertAndRecordPreflightLedgerBinding(dir, campaign, 'w-legacy', join(dir, 'missing.sqlite'))).toThrow(/bound budget ledger .* is missing/i);
      expect(existsSync(join(dir, 'preflight-ledger-binding.json'))).toBe(false);

      // Existing ledger with ZERO prior preflight run for w-legacy -> FAIL CLOSED
      initLedger({ ledgerPath: emptyLedger, programCapUsd: 85, reason: 'empty' });
      expect(() => assertAndRecordPreflightLedgerBinding(dir, campaign, 'w-legacy', emptyLedger)).toThrow(/lacks prior preflight run/i);
      expect(existsSync(join(dir, 'preflight-ledger-binding.json'))).toBe(false);

      // Existing ledger WITH prior preflight run for w-legacy -> SUCCEEDS and writes binding
      initLedger({ ledgerPath: validLedger, programCapUsd: 85, reason: 'valid' });
      const priorRun = BudgetRun.open({ runner: 'e6-locomo-preflight:w-legacy', budgetUsd: 1, estimateUsd: 0.03, ledgerPath: validLedger, programCapUsd: 85 });
      closeRun(validLedger, priorRun.runId);
      const binding = assertAndRecordPreflightLedgerBinding(dir, campaign, 'w-legacy', validLedger);
      expect(binding.created).toBe(true);
      expect(binding.hadPriorReceipt).toBe(true);
      expect(existsSync(binding.bindingPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#3: sub-estimate first-preflight BudgetRun.open refusal rolls back binding and stays retryable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6125-item3-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const fakeEnv = {
      ANTHROPIC_API_KEY: ['sk', 'ant', 'test'].join('-'),
      GEMINI_API_KEY: ['AIza', 'test', 'key'].join(''),
      OPENAI_API_KEY: ['sk', 'openai', 'test'].join('-'),
      PARTICLE_API_KEY: ['pt', 'test', 'key'].join('-'),
      VOYAGE_API_KEY: ['pa', 'test', 'key'].join('-'),
    };
    let probeCalls = 0;
    const okFetch = (async () => {
      probeCalls++;
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'ok' }],
        candidates: [{ content: { parts: [{ text: 'ok' }] } }],
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { prompt_tokens: 1, completion_tokens: 1, input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    try {
      // First preflight passes budgetUsd=0.01 < estimateUsd=0.03 -> fails in BudgetRun.open before any probe or SQLite row
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          liveKeys: true,
          paidWindow: 'w-retryable',
          budgetAuth: { ledgerPath, budgetUsd: 0.01, programCapUsd: 5 },
          gbrainTargetOverride: { commit: STEP_A_GBRAIN_COMMIT, version: STEP_A_GBRAIN_VERSION, packageSha256: STEP_A_GBRAIN_PACKAGE_SHA256 },
          env: fakeEnv,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/exceeds --budget-usd/i);
      expect(probeCalls).toBe(0);
      // Binding MUST have been rolled back so the directory is NOT permanently bricked
      expect(existsSync(join(dir, 'preflight-ledger-binding.json'))).toBe(false);

      // Retry with valid budgetUsd=1.00 on the same out-dir and ledger SUCCEEDS cleanly and returns preflight_run_id
      const rep = await runCampaignPreflight({
        campaign,
        out: dir,
        liveKeys: true,
        paidWindow: 'w-retryable',
        budgetAuth: { ledgerPath, budgetUsd: 1, programCapUsd: 5 },
        gbrainTargetOverride: { commit: STEP_A_GBRAIN_COMMIT, version: STEP_A_GBRAIN_VERSION, packageSha256: STEP_A_GBRAIN_PACKAGE_SHA256 },
        env: fakeEnv,
        fetchImpl: okFetch,
      });
      expect(rep.ok).toBe(true);
      expect(typeof rep.preflight_run_id).toBe('string');
      expect(probeCalls).toBe(3);
      expect(existsSync(join(dir, 'preflight-ledger-binding.json'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('#4: reconstructRetrieveRuns requires output-specific provenance for prior-only retrieve run IDs', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'gst6125-item4-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'gst6125-item4-b-'));
    const ledgerPath = join(dirA, 'shared.sqlite');
    try {
      initLedger({ ledgerPath, programCapUsd: 20, reason: 'gst6125-item4' });
      const tagA = retrieveOutDirTag(dirA);
      const tagB = retrieveOutDirTag(dirB);
      const shaA = retrieveOutDirSha256(dirA);

      const rLegacy = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-shared', budgetUsd: 2, estimateUsd: 0.2, ledgerPath, programCapUsd: 20 });
      rLegacy.settle(rLegacy.reserve(0.2, 'c1'), { usd: 0.11, input_tokens: 100, output_tokens: 0 });
      closeRun(ledgerPath, rLegacy.runId);

      const rTaggedA1 = BudgetRun.open({ runner: `e6-locomo-retrieve:w-shared:${tagA}`, budgetUsd: 2, estimateUsd: 0.2, ledgerPath, programCapUsd: 20 });
      rTaggedA1.settle(rTaggedA1.reserve(0.2, 'c2'), { usd: 0.14, input_tokens: 100, output_tokens: 0 });
      closeRun(ledgerPath, rTaggedA1.runId);

      const rTaggedA2 = BudgetRun.open({ runner: `e6-locomo-retrieve:w-shared:${tagA}`, budgetUsd: 2, estimateUsd: 0.2, ledgerPath, programCapUsd: 20 });
      rTaggedA2.settle(rTaggedA2.reserve(0.2, 'c3'), { usd: 0.16, input_tokens: 100, output_tokens: 0 });
      closeRun(ledgerPath, rTaggedA2.runId);

      const rForeignB = BudgetRun.open({ runner: `e6-locomo-retrieve:w-shared:${tagB}`, budgetUsd: 2, estimateUsd: 0.2, ledgerPath, programCapUsd: 20 });
      rForeignB.settle(rForeignB.reserve(0.5, 'c-other'), { usd: 0.45, input_tokens: 300, output_tokens: 0 });
      closeRun(ledgerPath, rForeignB.runId);

      // Untagged legacy prior-only run WITHOUT output provenance -> FAIL CLOSED
      expect(() => reconstructRetrieveRuns(
        { retrieve_runs: { [rLegacy.runId]: 0.11 }, budget_run_id: rLegacy.runId },
        [rTaggedA2.runId],
        ledgerPath,
        false,
        { paidWindow: 'w-shared', outDir: dirA },
      )).toThrow(/output-specific provenance/i);

      // Foreign same-window tagged run from dirB in dirA's prior receipt -> FAIL CLOSED
      expect(() => reconstructRetrieveRuns(
        { retrieve_runs: { [rForeignB.runId]: 0.45 }, budget_run_id: rForeignB.runId },
        [rTaggedA2.runId],
        ledgerPath,
        false,
        { paidWindow: 'w-shared', outDir: dirA },
      )).toThrow(/output tag/i);

      // Tagged prior-only run from dirA -> verified via SQLite runner tag and summed cleanly
      const taggedRes = reconstructRetrieveRuns(
        { retrieve_runs: { [rTaggedA1.runId]: 0.14 }, budget_run_id: rTaggedA1.runId },
        [rTaggedA2.runId],
        ledgerPath,
        false,
        { paidWindow: 'w-shared', outDir: dirA },
      );
      expect(taggedRes.cumulative_retrieve_usd).toBeCloseTo(0.30, 6);

      // Legacy untagged prior-only run WITH explicit matching out_dir_sha256 + retrieve_run_provenance -> accepted
      const legacyProven = reconstructRetrieveRuns(
        {
          retrieve_runs: { [rLegacy.runId]: 0.11 },
          budget_run_id: rLegacy.runId,
          out_dir_sha256: shaA,
          retrieve_run_provenance: { [rLegacy.runId]: shaA },
        },
        [rTaggedA2.runId],
        ledgerPath,
        false,
        { paidWindow: 'w-shared', outDir: dirA },
      );
      expect(legacyProven.cumulative_retrieve_usd).toBeCloseTo(0.27, 6);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test('#5: judgedAnswerDigest blocks stale/undigested judgment reuse and export', () => {
    const ansV1 = { outcome: 'scored' as const, text: 'May 7, 2023', context_sha256: 'ctx-1' };
    const ansV2 = { outcome: 'scored' as const, text: 'May 8, 2023', context_sha256: 'ctx-1' };
    const d1 = judgedAnswerDigest(ansV1);
    const d2 = judgedAnswerDigest(ansV2);
    expect(d1).not.toBe(d2);

    expect(needsJudgment(ansV1, { outcome: 'scored', answer_sha256: d1 }, { requireDigest: true })).toBe(false);
    expect(needsJudgment(ansV1, { outcome: 'scored' }, { requireDigest: true })).toBe(true);
    expect(needsJudgment(ansV2, { outcome: 'scored', answer_sha256: d1 }, { requireDigest: true })).toBe(true);
    // Legacy #800 rows without answer_sha256 remain reusable (not re-judged), while present mismatched digests are still caught
    expect(needsJudgment(ansV1, { outcome: 'scored' }, { requireDigest: false })).toBe(false);
    expect(needsJudgment(ansV2, { outcome: 'scored', answer_sha256: d1 }, { requireDigest: false })).toBe(true);

    // Verify published DATE_REPACK_CAMPAIGN_ID keeps pre-change pool hash and accepts legacy rows without answer_sha256
    const legacyCampaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];
    const legacyArms = campaignArms(legacyCampaign);
    const legacyAns = new Map<string, { outcome: 'scored'; safety_stop: boolean; context_sha256: string; text: string }>();
    const legacyJ = new Map<string, { judge: string; outcome: 'scored'; verdict: 'yes'; score: number }>();
    for (const arm of legacyArms) {
      for (const r of legacyCampaign.readers) {
        legacyAns.set(`${arm}|${r}|q-1`, { outcome: 'scored', safety_stop: false, context_sha256: 'ctx-1', text: 'May 7, 2023' });
        legacyJ.set(`${arm}|${r}|q-1`, { judge: 'openai:gpt-6.2-astra', outcome: 'scored', verdict: 'yes', score: 1 });
      }
    }
    const q1 = [{ id: 'q-1', conversation: 'c1', category: 'temporal', abstention: false, gold: [], question: 'When?', answer: 'May 7, 2023' }];
    expect(() => assertCompleteJudgmentPool({
      campaign: legacyCampaign,
      judge: 'openai:gpt-6.2-astra',
      readers: legacyCampaign.readers,
      questions: q1,
      ansMap: legacyAns,
      jRows: legacyJ,
    })).not.toThrow();
    const expectedPreChangeEntries = [...legacyArms].sort().flatMap(arm =>
      [...legacyCampaign.readers].sort().map(r => [
        arm, r, 'q-1', 'scored', false, 'ctx-1', createHash('sha256').update('May 7, 2023').digest('hex'), 'scored', 'yes', 1,
      ]),
    );
    const expectedPreChangeSha = createHash('sha256').update(JSON.stringify({
      schema: 'e6-locomo-judgment-pool/v1',
      campaign: DATE_REPACK_CAMPAIGN_ID,
      judge: 'openai:gpt-6.2-astra',
      entries: expectedPreChangeEntries,
    })).digest('hex');
    expect(computeJudgmentPoolSha256({
      campaignId: DATE_REPACK_CAMPAIGN_ID,
      judge: 'openai:gpt-6.2-astra',
      readers: legacyCampaign.readers,
      arms: legacyArms,
      questions: [{ id: 'q-1' }],
      ansMap: legacyAns,
      jRows: legacyJ,
    })).toBe(expectedPreChangeSha);

    const arms = campaignArms(campaign);
    const judge = 'openai:gpt-6.2-astra';
    const ansMap = new Map<string, { outcome: 'scored'; safety_stop: boolean; context_sha256: string; text: string }>();
    const jRows = new Map<string, { judge: string; outcome: 'scored'; verdict: 'yes'; score: number; answer_sha256?: string }>();
    for (const arm of arms) {
      for (const r of campaign.readers) {
        ansMap.set(`${arm}|${r}|q-1`, { outcome: 'scored', safety_stop: false, context_sha256: 'ctx-1', text: 'May 7, 2023' });
        jRows.set(`${arm}|${r}|q-1`, { judge, outcome: 'scored', verdict: 'yes', score: 1, answer_sha256: d1 });
      }
    }
    expect(() => assertCompleteJudgmentPool({ campaign, judge, readers: campaign.readers, questions: q1, ansMap, jRows })).not.toThrow();

    ansMap.set(`gbrain_12k|${campaign.readers[0]}|q-1`, { outcome: 'scored', safety_stop: false, context_sha256: 'ctx-1', text: 'May 8, 2023' });
    expect(() => assertCompleteJudgmentPool({ campaign, judge, readers: campaign.readers, questions: q1, ansMap, jRows })).toThrow(/answer_sha256 mismatch/i);
  });

  test('#6: pilot launch gate requires 10 distinct preregistered pilot IDs across all 3 arms', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gst6125-item6-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const canonicalPilot = selectPilotQuestions(loadFrozenLocomoSelection() as unknown as MemoryQuestion[], 10)
      .map(q => ({ id: q.id, conversation: q.conversation, category: q.category }));
    try {
      initLedger({ ledgerPath, programCapUsd: 85, reason: 'gst6125-item6' });
      const pfRun = BudgetRun.open({ runner: 'e6-locomo-preflight:w-pilot', budgetUsd: 1, estimateUsd: 0.03, ledgerPath, programCapUsd: 85 });
      closeRun(ledgerPath, pfRun.runId);
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-pilot',
        preflight_run_id: pfRun.runId, budget_ledger_path: ledgerPath,
        gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        checked_at: '2026-12-11T00:00:00Z',
      }));

      // Duplicate ID repeated 10 times (length === 10) -> FAIL CLOSED
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(Array.from({ length: 10 }, () => canonicalPilot[0])));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-pilot', ledgerPath)).toThrow(/duplicate pilot question id/i);

      // 10 distinct fabricated non-preregistered IDs -> FAIL CLOSED
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(
        Array.from({ length: 10 }, (_, i) => ({ id: `fake-pilot-${i + 1}`, conversation: 'conv-42', category: 'temporal' })),
      ));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-pilot', ledgerPath)).toThrow(/not in the preregistered 10-question LoCoMo10 pilot set/i);

      // Exact 10 distinct preregistered pilot IDs + complete 3-arm pilot artifacts -> PASSES
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(canonicalPilot));
      writeFileSync(join(dir, 'pilot-retrieve-receipt.json'), JSON.stringify({
        pilot: true, campaign: campaign.id, date_repack: true,
        gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        questions_retrieved: 10,
        arm_token_stats: { gbrain_5k: { questions: 10 }, gbrain_12k: { questions: 10 } },
        fidelity: { embedding_deferred_pages: 0, rerank_missing_queries: 0 },
      }));
      const arms = campaignArms(campaign);
      expect(arms).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
      const ansDigest = judgedAnswerDigest({ text: 'ok', context_sha256: 'ctx-p' });
      const jLines: string[] = [];
      for (const arm of arms) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const r of campaign.readers) {
          const pMeta = r.startsWith('particle:')
            ? { sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: { weight_version: 'p1-2026-12' } }
            : {};
          writeFileSync(
            join(armDir, `${slug(r)}.ndjson`),
            canonicalPilot.map(q => JSON.stringify({ question_id: q.id, arm, reader: r, outcome: 'scored', text: 'ok', context_sha256: 'ctx-p', ...pMeta })).join('\n') + '\n',
          );
          for (const q of canonicalPilot) {
            jLines.push(JSON.stringify({ question_id: q.id, arm, reader: r, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1, answer_sha256: ansDigest }));
          }
        }
      }
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), jLines.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-pilot', ledgerPath)).not.toThrow();

      // Missing Particle provenance on pilot answer -> FAIL CLOSED
      const pFile = join(dir, 'pilot', 'answers', 'gbrain_5k', `${slug('particle:particle-1')}.ndjson`);
      const pSaved = readFileSync(pFile, 'utf8');
      writeFileSync(
        pFile,
        canonicalPilot.map(q => JSON.stringify({ question_id: q.id, arm: 'gbrain_5k', reader: 'particle:particle-1', outcome: 'scored', text: 'ok', context_sha256: 'ctx-p' })).join('\n') + '\n',
      );
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-pilot', ledgerPath)).toThrow(/missing Particle req\.sent or response_meta\.weight_version/i);
      writeFileSync(pFile, pSaved);

      // Pilot entry validation fails closed before any pilot spend on tampered pilot-questions.json
      expect(() => assertValidPilotQuestions(canonicalPilot.slice(0, 3) as unknown as MemoryQuestion[], campaign, 'pilot-questions.json')).toThrow(/requires exactly 10 pilot questions/i);

      // Tampering a pilot judgment answer_sha256 -> FAIL CLOSED
      const badLines = [jLines[0]!.replace(ansDigest, '0'.repeat(64)), ...jLines.slice(1)];
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), badLines.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-pilot', ledgerPath)).toThrow(/answer_sha256 mismatch/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('2026-12-11-locomo10-step-a-v060835 campaign, 12k balanced arm, delivered tokens, & preregistration', () => {
  const campaign = CAMPAIGNS[STEP_A_CAMPAIGN_ID];

  test('freezes gbrain v0.60.835.0 target, refuses newer installed pin, and passes keyless preflight under frozen override with zero network calls', async () => {
    expect(resolveCampaign(STEP_A_CAMPAIGN_ID).id).toBe(STEP_A_CAMPAIGN_ID);
    expect(campaign.gbrainVersion).toBe(STEP_A_GBRAIN_VERSION);
    expect(campaign.gbrainCommit).toBe(STEP_A_GBRAIN_COMMIT);
    expect(campaign.gbrainPackageSha256).toBe(STEP_A_GBRAIN_PACKAGE_SHA256);
    const gut = resolveGbrainUnderTest(null);

    const origFetch = globalThis.fetch;
    let netCalls = 0;
    globalThis.fetch = (async () => { netCalls++; throw new Error('unexpected network'); }) as unknown as typeof fetch;
    try {
      if (gut.version !== STEP_A_GBRAIN_VERSION) {
        await expect(runCampaignPreflight({ campaign, liveKeys: false })).rejects.toThrow(/mismatch/i);
      }
      const rep = await runCampaignPreflight({
        campaign,
        liveKeys: false,
        gbrainTargetOverride: {
          commit: STEP_A_GBRAIN_COMMIT,
          version: STEP_A_GBRAIN_VERSION,
          packageSha256: STEP_A_GBRAIN_PACKAGE_SHA256,
        },
      });
      expect(rep.ok).toBe(true);
      expect(rep.arms).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
      expect(rep.gbrain_target.version).toBe('0.60.835.0');
      expect(rep.gbrain_target.package_sha256).toBe(STEP_A_GBRAIN_PACKAGE_SHA256);
      expect(rep.panels['openai:gpt-6.2-astra']?.voters).toEqual([
        'anthropic:claude-opus-5-5',
        'xai:grok-4.7',
        'meta:muse-spark-1.3',
      ]);
      expect(rep.panels['openai:gpt-6.2-astra']?.families).not.toContain('google');
      expect(rep.panels['openai:gpt-6.2-astra']?.families).not.toContain('openai');
      expect(netCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    const panel = panelFor('openai:gpt-6.2-astra', 'family', panelOptionsFor('openai:gpt-6.2-astra', campaign));
    expect(panel.map(v => v.model)).toEqual(['anthropic:claude-opus-5-5', 'xai:grok-4.7', 'meta:muse-spark-1.3']);
  });

  test('gbrain_12k packs production balanced 12k evidence strictly above gbrain_5k continuity cap and logs exact delivered tokens', () => {
    const [spec5k, spec12k] = campaign.gbrainArms;
    expect(spec5k).toMatchObject({ arm: 'gbrain_5k', budgetTokens: GBRAIN_BUDGET_TOKENS, budgetUnit: 'max-reader-calibrated' });
    expect(spec12k).toMatchObject({ arm: 'gbrain_12k', budgetTokens: GBRAIN_BALANCED_BUDGET_TOKENS, budgetUnit: 'chars-per-4-approx' });

    const rCounter = readerCounter([...campaign.readers]);
    const bodyLine = 'Caroline: We talked about the pottery workshop in Portland and the summer art show on May 14, 2023.';
    const chunkText = Array.from({ length: 20 }, (_, j) => `${bodyLine} Detail ${j + 1}.`).join('\n');
    const items: Item[] = Array.from({ length: 25 }, (_, i) => ({
      id: `chat/sess-${String(i + 1).padStart(2, '0')}#${i}`,
      rank: i + 1,
      type: 'chunk',
      title: `Conversation on 2023-05-${String((i % 28) + 1).padStart(2, '0')}`,
      text: chunkText,
      source_ids: [`src-sess-${String(i + 1).padStart(2, '0')}`],
      valid_from: `2023-05-${String((i % 28) + 1).padStart(2, '0')}`,
      valid_to: null,
      provenance_status: 'exact',
    }));
    const q: MemoryQuestion = {
      id: 'conv-42:q027',
      conversation: 'conv-42',
      category: 'multi-hop',
      question: 'Which two workshops did Caroline attend?',
      answer: 'pottery and painting',
      gold: ['s1', 's2'],
      abstention: false,
    };

    const packed5k = packGbrainArmContext(spec5k!, q, items, {
      sessionOf: () => undefined,
      fallbackDate: '2023-06-01',
      readerCounter: rCounter,
      dateRepack: true,
    });
    const packed12k = packGbrainArmContext(spec12k!, q, items, {
      sessionOf: () => undefined,
      fallbackDate: '2023-06-01',
      readerCounter: rCounter,
      dateRepack: true,
    });

    expect(packed5k.metrics.packed_tokens).toBeLessThanOrEqual(8000);
    expect(packed5k.metrics.reader_context_tokens['anthropic:claude-opus-5-5']!).toBeLessThanOrEqual(8000);
    expect(packed5k.metrics.approx_context_tokens).toBeLessThan(6500);

    expect(packed12k.metrics.packed_tokens).toBeLessThanOrEqual(12_000);
    expect(packed12k.metrics.approx_context_tokens).toBeGreaterThan(10_000);
    expect(packed12k.metrics.packed_sources).toBeGreaterThan(packed5k.metrics.packed_sources);
    expect(packed12k.metrics.reader_prompt_tokens['gemini:gemini-4-neon']!).toBeGreaterThan(
      packed5k.metrics.reader_prompt_tokens['gemini:gemini-4-neon']! * 1.6,
    );

    const dist = summarizeTokenDistribution([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
    expect(dist).toEqual({ n: 10, mean: 550, median: 550, p95: 1000, min: 100, max: 1000 });

    const armStats = summarizeArmContexts('gbrain_12k', 12_000, 'chars-per-4-approx', [packed12k.contextRow], campaign.readers);
    expect(armStats.configured_budget_tokens).toBe(12_000);
    expect(armStats.configured_budget_unit).toBe('chars-per-4-approx');
    expect(armStats.delivered_prompt_tokens_by_reader['anthropic:claude-opus-5-5']?.median).toBe(
      packed12k.metrics.reader_prompt_tokens['anthropic:claude-opus-5-5'],
    );

    // Single-retrieval consistency check across gbrain_5k and gbrain_12k fails closed on mixed-retrieval contexts
    const rMap = new Map([
      [q.id, { question_id: q.id, arm_packs: { gbrain_5k: packed5k.metrics, gbrain_12k: packed12k.metrics } }],
    ]);
    const cByArm = new Map([
      ['gbrain_5k' as const, new Map([[q.id, packed5k.contextRow]])],
      ['gbrain_12k' as const, new Map([[q.id, packed12k.contextRow]])],
    ]);
    expect(() => assertConsistentArmContexts(campaign, [q], rMap, cByArm)).not.toThrow();
    const mismatchedByArm = new Map([
      ['gbrain_5k' as const, new Map([[q.id, packed5k.contextRow]])],
      ['gbrain_12k' as const, new Map([[q.id, { ...packed12k.contextRow, context_sha256: 'different-retrieval-sha' }]])],
    ]);
    expect(() => assertConsistentArmContexts(campaign, [q], rMap, mismatchedByArm)).toThrow(/mixed-retrieval resume refused/i);

    // Symlinked --out path resolves to the same canonical retrieveOutDirSha256 as the real path
    const symBase = mkdtempSync(join(tmpdir(), 'step-a-sym-'));
    try {
      const realOut = join(symBase, 'real-out');
      const linkOut = join(symBase, 'link-out');
      mkdirSync(realOut);
      symlinkSync(realOut, linkOut);
      expect(retrieveOutDirSha256(linkOut)).toBe(retrieveOutDirSha256(realOut));
      expect(retrieveOutDirTag(linkOut)).toBe(retrieveOutDirTag(realOut));
    } finally {
      rmSync(symBase, { recursive: true, force: true });
    }
  });

  test('resolveArmSelection, 3-arm panel-export/panel-check (40 per arm = 120), and 3-arm analyze work end-to-end keylessly', async () => {
    expect(resolveArmSelection(undefined, campaign)).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
    expect(resolveArmSelection('all', campaign)).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
    expect(resolveArmSelection('paste', campaign)).toEqual(['whole-conversation-paste']);
    expect(resolveArmSelection('gbrain_5k,gbrain_12k', campaign)).toEqual(['gbrain_5k', 'gbrain_12k']);
    expect(() => resolveArmSelection('bogus-arm', campaign)).toThrow(/invalid --arm/i);
    expect(parseArmFlag(['answer', '--arm=gbrain_5k'])).toBe('gbrain_5k');
    expect(parseArmFlag(['answer', '--arm', 'gbrain_12k'])).toBe('gbrain_12k');
    expect(() => parseArmFlag(['answer', '--arm'])).toThrow(/missing arm value/i);
    expect(() => parseArmFlag(['answer', '--arm', '--pilot'])).toThrow(/missing arm value/i);
    expect(() => parseArmFlag(['answer', '--arm='])).toThrow(/empty arm value/i);
    expect(hasRequiredParticleProvenance({ sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: { weight_version: 'p1-v1' } })).toBe(true);
    // Live Particle responses may omit metadata.weight_version; explicit persisted null is valid provenance, whereas missing response_meta/key or empty string fails closed
    expect(hasRequiredParticleProvenance({ sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: { weight_version: null } })).toBe(true);
    expect(hasRequiredParticleProvenance({ sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: {} })).toBe(false);
    expect(hasRequiredParticleProvenance({ sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: { weight_version: '' } })).toBe(false);
    expect(hasRequiredParticleProvenance({ sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 } })).toBe(false);

    const allReaders = new Set(campaign.readers);
    expect(() => assertPanelCompleteness(campaign, 120, { gbrain_5k: 40, gbrain_12k: 40, 'whole-conversation-paste': 40 }, allReaders, campaign.readers, 120)).not.toThrow();
    expect(() => assertPanelCompleteness(campaign, 120, { gbrain_5k: 60, gbrain_12k: 20, 'whole-conversation-paste': 40 }, allReaders, campaign.readers, 120)).toThrow(/exactly 40/);

    const dir = mkdtempSync(join(tmpdir(), 'step-a-3arm-e2e-'));
    const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
    const judge = 'openai:gpt-6.2-astra';
    const arms = campaignArms(campaign);
    const committedSelection = loadFrozenLocomoSelection();
    const qs = committedSelection.map((entry, i) => ({
      id: entry.id,
      conversation: entry.conversation,
      category: entry.category,
      question: `StepA Q${i + 1}?`,
      answer: `StepA A${i + 1}`,
      abstention: entry.abstention,
      gold: [...entry.gold],
    }));
    const fixtureSelection: FrozenLocomoSelectionEntry[] = qs.map(q => ({
      id: q.id,
      conversation: q.conversation,
      category: q.category,
      abstention: q.abstention,
      gold: q.gold,
      question_sha256: sha256Hex(q.question),
      answer_sha256: sha256Hex(q.answer),
    }));
    try {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: STEP_A_CAMPAIGN_ID, date_repack: true }, null, 2) + '\n');
      writeFileSync(join(dir, 'questions.json'), JSON.stringify(qs, null, 2) + '\n');
      writeFileSync(join(dir, 'retrieve-receipt.json'), JSON.stringify({
        schema: 'e6-locomo-retrieve-receipt/v1',
        campaign: STEP_A_CAMPAIGN_ID,
        date_repack: true,
        gbrain_commit: STEP_A_GBRAIN_COMMIT,
        gbrain_version: STEP_A_GBRAIN_VERSION,
        cumulative_retrieve_usd: 0.12,
      }, null, 2) + '\n');
      writeFileSync(join(dir, 'retrievals.ndjson'), qs.map(q => JSON.stringify({
        question_id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length,
        service_ms: 10, hits: 20, rerank_present: true, embedding_deferred_pages: 0,
        recall_all_5: q.abstention ? null : 1, recall_any_5: q.abstention ? null : 1,
        recall_all_10: q.abstention ? null : 1, recall_any_10: q.abstention ? null : 1,
        packed_tokens: 7950, packed_sources: 9, context_sha256: `ctx-gbrain_5k-${q.id}`, date_repack: true,
        arm_packs: {
          gbrain_5k: { context_sha256: `ctx-gbrain_5k-${q.id}` },
          gbrain_12k: { context_sha256: `ctx-gbrain_12k-${q.id}` },
        },
      })).join('\n') + '\n');

      for (const spec of campaign.gbrainArms) {
        const tok = spec.arm === 'gbrain_12k' ? 11_800 : 5_400;
        writeFileSync(join(dir, spec.contextsFile), qs.map(q => JSON.stringify({
          question_id: q.id, conversation: q.conversation, category: q.category, arm: spec.arm,
          tokens: spec.arm === 'gbrain_12k' ? 11_800 : 7_950,
          budget_tokens: spec.budgetTokens, budget_unit: spec.budgetUnit,
          approx_context_tokens: tok, approx_prompt_tokens: tok + 40,
          reader_context_tokens: { 'anthropic:claude-opus-5-5': Math.round(tok * 1.45), 'gemini:gemini-4-neon': tok, 'particle:particle-1': Math.round(tok * 1.05) },
          reader_prompt_tokens: { 'anthropic:claude-opus-5-5': Math.round(tok * 1.45) + 60, 'gemini:gemini-4-neon': tok + 40, 'particle:particle-1': Math.round(tok * 1.05) + 45 },
          packed_sources: spec.arm === 'gbrain_12k' ? 18 : 9,
          context_sha256: `ctx-${spec.arm}-${q.id}`, prompt: 'p', date_repack: true,
        })).join('\n') + '\n');
      }
      writeFileSync(join(dir, 'paste-contexts.ndjson'), qs.map(q => JSON.stringify({
        question_id: q.id, conversation: q.conversation, category: q.category, arm: 'whole-conversation-paste',
        tokens: 24_000, budget_tokens: null, budget_unit: 'unbounded',
        approx_context_tokens: 24_000, approx_prompt_tokens: 24_050,
        reader_context_tokens: { 'anthropic:claude-opus-5-5': 34_000, 'gemini:gemini-4-neon': 23_000, 'particle:particle-1': 22_500 },
        reader_prompt_tokens: { 'anthropic:claude-opus-5-5': 34_050, 'gemini:gemini-4-neon': 23_050, 'particle:particle-1': 22_550 },
        context_sha256: `ctx-paste-${q.id}`, prompt: 'p',
      })).join('\n') + '\n');

      mkdirSync(join(dir, 'judgments'), { recursive: true });
      const allJudgments: Array<Record<string, unknown>> = [];
      for (const arm of arms) {
        const armDir = join(dir, 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const reader of campaign.readers) {
          const aRows = qs.map((q, idx) => {
            const ok = arm === 'gbrain_12k' ? idx % 4 !== 0 : idx % 2 === 0;
            const text = ok ? q.answer : 'wrong';
            const ctxSha = `ctx-${arm === 'whole-conversation-paste' ? 'paste' : arm}-${q.id}`;
            return {
              question_id: q.id, conversation: q.conversation, category: q.category, arm, reader,
              outcome: 'scored', safety_stop: false, text, finish: 'stop', response_model: reader,
              usage: { input: arm === 'gbrain_12k' ? 11_800 : arm === 'gbrain_5k' ? 5_800 : 23_000, output: 15, cache_read: 0, cache_write: 0 },
              usd: 0.001, latency_ms: 40, context_sha256: ctxSha,
              delivered_prompt_tokens: arm === 'gbrain_12k' ? 11_840 : arm === 'gbrain_5k' ? 5_440 : 23_050,
              ...(reader === 'particle:particle-1'
                ? { sent: { effort_sent: 'medium', effort_effective: 'medium', output_limit: 2048 }, response_meta: { weight_version: 'p1-2026-12' } }
                : {}),
            };
          });
          writeFileSync(join(armDir, `${slug(reader)}.ndjson`), aRows.map(r => JSON.stringify(r)).join('\n') + '\n');
          for (const row of aRows) {
            const ok = row.text !== 'wrong';
            allJudgments.push({
              question_id: row.question_id, conversation: row.conversation, category: row.category, arm, reader, judge,
              outcome: 'scored', score: ok ? 1 : 0, verdict: ok ? 'yes' : 'no', qa_trap: false, template: null, raw: [], calls: 1,
              answer_sha256: judgedAnswerDigest({ text: row.text, context_sha256: row.context_sha256 }),
            });
          }
        }
      }
      writeFileSync(join(dir, 'judgments', `${slug(judge)}.ndjson`), allJudgments.map(r => JSON.stringify(r)).join('\n') + '\n');

      await cmdPanelExport(['panel-export', '--out', dir], dir, fixtureSelection);
      const panelDir = join(dir, 'panel', slug(judge));
      const metas = readFileSync(join(panelDir, 'meta.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; arm: string; judge_verdict: string; item_sha256: string });
      expect(metas.length).toBe(120);
      expect(metas.filter(m => m.arm === 'gbrain_5k').length).toBe(40);
      expect(metas.filter(m => m.arm === 'gbrain_12k').length).toBe(40);
      expect(metas.filter(m => m.arm === 'whole-conversation-paste').length).toBe(40);

      const panelManifest = JSON.parse(readFileSync(join(panelDir, 'manifest.json'), 'utf8')) as { voters: string[] };
      for (const voter of panelManifest.voters) {
        writeFileSync(
          join(panelDir, `votes-${slug(voter)}.jsonl`),
          metas.map(m => JSON.stringify({ id: m.id, model: voter, item_sha256: m.item_sha256, text: JSON.stringify({ label: m.judge_verdict, reason: 'ok' }) })).join('\n') + '\n',
        );
      }

      cmdPanelCheck(['panel-check', '--out', dir, '--judge', judge], dir, fixtureSelection);
      cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection);
      const analysis = JSON.parse(readFileSync(join(dir, 'analysis.json'), 'utf8')) as any;
      expect(analysis.publication_gate.passes).toBe(true);
      expect(analysis.arms).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
      expect(analysis.arm_token_budgets.gbrain_5k.configured_budget_tokens).toBe(8000);
      expect(analysis.arm_token_budgets.gbrain_12k.configured_budget_tokens).toBe(12000);
      expect(analysis.arm_token_budgets['whole-conversation-paste'].configured_budget_tokens).toBeNull();
      expect(analysis.pooled_comparisons.gbrain_12k_minus_gbrain_5k.delta).toBeCloseTo(0.25, 4);
      expect(analysis.pooled_comparisons.gbrain_12k_minus_gbrain_5k.by_category['multi-hop'].n_pairs).toBe(96);
      expect(analysis.pooled_comparisons.gbrain_12k_minus_paste.delta).toBeCloseTo(0.25, 4);
      // Ex 14 #7: baseline comparison joins committed v0.60.829.0 (#800) judgments automatically
      expect(existsSync(V060829_BASELINE_JUDGMENTS_PATH)).toBe(true);
      expect(analysis.baseline_comparison.baseline_gbrain_arm).toBe('gbrain-v060829-date-repack');
      expect(analysis.baseline_comparison.baseline_judgments_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(analysis.baseline_comparison.pooled.gbrain_5k_minus_v060829_5k.n_pairs).toBe(600);
      expect(analysis.baseline_comparison.pooled.gbrain_5k_minus_v060829_5k.by_category['multi-hop'].n_pairs).toBe(96);
      expect(analysis.baseline_comparison.pooled.gbrain_12k_minus_v060829_5k.n_pairs).toBe(600);
      expect(analysis.baseline_comparison.pooled.paste_stability_v060835_minus_v060829.n_pairs).toBe(600);
      expect(analysis.baseline_comparison.per_reader['anthropic:claude-opus-5-5'].gbrain_5k_minus_v060829_5k.n_pairs).toBe(200);
      expect(analysis.baseline_comparison.per_reader['anthropic:claude-opus-5-5'].gbrain_5k_minus_v060829_5k.by_category['multi-hop'].n_pairs).toBe(32);
      expect(analysis.per_reader['gemini:gemini-4-neon'].arms.gbrain_12k.delivered_tokens.local_prompt_tokens.median).toBe(11840);
      expect(analysis.per_reader['gemini:gemini-4-neon'].arms.gbrain_12k.delivered_tokens.provider_input_tokens.median).toBe(11800);
      // Budget-only comparison omits legacy paste_acc/paste_only aliases while paste comparisons keep them
      expect(analysis.per_reader['gemini:gemini-4-neon'].paired_comparisons.gbrain_12k_minus_gbrain_5k.paste_acc).toBeUndefined();
      expect(analysis.per_reader['gemini:gemini-4-neon'].paired_comparisons.gbrain_12k_minus_gbrain_5k.paste_only).toBeUndefined();
      expect(analysis.per_reader['gemini:gemini-4-neon'].paired_comparisons.gbrain_5k_minus_paste.paste_acc).toBeDefined();

      // Publication gate fails closed if a scored Particle answer loses weight_version provenance
      const pAnsPath = join(dir, 'answers', 'gbrain_12k', `${slug('particle:particle-1')}.ndjson`);
      const pAnsOrig = readFileSync(pAnsPath, 'utf8');
      const firstLine = JSON.parse(pAnsOrig.split('\n')[0]!) as Record<string, unknown>;
      delete firstLine.response_meta;
      writeFileSync(pAnsPath, [JSON.stringify(firstLine), ...pAnsOrig.trim().split('\n').slice(1)].join('\n') + '\n');
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/missing Particle req\.sent or response_meta\.weight_version/i);
      writeFileSync(pAnsPath, pAnsOrig);

      // Publication gate fails closed if an answer context_sha256 drifts from the latest arm context row
      const ctx12kPath = join(dir, 'gbrain-12k-contexts.ndjson');
      const ctx12kOrig = readFileSync(ctx12kPath, 'utf8');
      const firstCtx = JSON.parse(ctx12kOrig.split('\n')[0]!) as Record<string, unknown>;
      firstCtx.context_sha256 = 'regenerated-context-sha';
      writeFileSync(ctx12kPath, [JSON.stringify(firstCtx), ...ctx12kOrig.trim().split('\n').slice(1)].join('\n') + '\n');
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/answer\/context consistency failure/i);
      writeFileSync(ctx12kPath, ctx12kOrig);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('preregistration document and registry entry pass all R79/R112/R133/R145/R153 and practice checks', () => {
    const md = readFileSync(PREREG_MD_PATH, 'utf8');
    expect(md.split('\n').length).toBeLessThanOrEqual(70);
    expect(md).not.toMatch(/\$/);
    warnOnDashes(PREREG_MD_PATH.slice(ROOT.length + 1), md);
    expect(md).toContain('02007baa33ad2ed542b5d56674c1aa21410ab1ed');
    expect(md).toContain('7826efbb16a737f4fe6aae8b7c62da8a6bfa5a49d526c4e394817e6fd92f1cff');
    expect(md).toContain('gbrain_5k');
    expect(md).toContain('gbrain_12k');
    expect(md).toContain('whole-conversation-paste');
    expect(md).toContain('no causal "dates closed the gap"');
    expect(md).toContain("gbrain is Garry Tan's own project.");
    expect(md).toContain('Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.');

    const reg = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as { schema_version: number; experiments: PracticeEntry[] };
    expect(reg.schema_version).toBe(1);
    expect(reg.experiments.length).toBe(1);
    const entry = reg.experiments[0]!;
    expect(entry.id).toBe(STEP_A_CAMPAIGN_ID);
    expect(entry.arms).toEqual(['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']);
    expect(JSON.stringify(entry)).not.toMatch(/\$/);
    warnOnDashes(REGISTRY_JSON_PATH.slice(ROOT.length + 1), JSON.stringify(entry, null, 2));
    expect(checkModels(entry)).toEqual([]);
    expect(checkEntry(entry, ROOT)).toEqual([]);
  });
});

describe('Ex 14 Commit 1 runner-hardening fixes (GST-6305 pre-paid gate)', () => {
  const campaign = CAMPAIGNS[STEP_A_CAMPAIGN_ID];

  test('Ex 14 #1: assertConsistentArmContexts and isRetrievalQuestionPending fail closed when arm_packs[arm].context_sha256 is absent on multi-arm Step A', () => {
    const q = { id: 'conv-26:q002' };
    const ctx5k = new Map([[q.id, { question_id: q.id, context_sha256: 'sha-5k' }]]);
    const ctx12k = new Map([[q.id, { question_id: q.id, context_sha256: 'sha-12k' }]]);
    const cByArm = new Map<'gbrain_5k' | 'gbrain_12k', Map<string, { question_id: string; context_sha256: string }>>([
      ['gbrain_5k', ctx5k],
      ['gbrain_12k', ctx12k],
    ]);

    // Missing arm_packs entirely -> FAIL CLOSED & pending
    const rMissingAll = new Map([[q.id, { question_id: q.id }]]);
    expect(() => assertConsistentArmContexts(campaign, [q], rMissingAll, cByArm)).toThrow(/missing arm_packs.gbrain_5k.context_sha256/i);
    expect(isRetrievalQuestionPending(campaign, q.id, rMissingAll, cByArm)).toBe(true);

    // Missing only gbrain_12k arm_pack sha -> FAIL CLOSED & pending
    const rMissing12k = new Map([[q.id, { question_id: q.id, arm_packs: { gbrain_5k: { context_sha256: 'sha-5k' } } as any }]]);
    expect(() => assertConsistentArmContexts(campaign, [q], rMissing12k, cByArm)).toThrow(/missing arm_packs.gbrain_12k.context_sha256/i);
    expect(isRetrievalQuestionPending(campaign, q.id, rMissing12k, cByArm)).toBe(true);

    // Both present and matching -> PASS & not pending
    const rComplete = new Map([[q.id, { question_id: q.id, arm_packs: { gbrain_5k: { context_sha256: 'sha-5k' }, gbrain_12k: { context_sha256: 'sha-12k' } } as any }]]);
    expect(() => assertConsistentArmContexts(campaign, [q], rComplete, cByArm)).not.toThrow();
    expect(isRetrievalQuestionPending(campaign, q.id, rComplete, cByArm)).toBe(false);

    // Single-arm historical v0.60.829.0 campaign without arm_packs remains backward-compatible
    const v829Campaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];
    const singleCByArm = new Map([['gbrain-v060829-date-repack' as const, new Map([[q.id, { question_id: q.id, context_sha256: 'sha-5k' }]])]]);
    expect(() => assertConsistentArmContexts(v829Campaign, [q], rMissingAll, singleCByArm)).not.toThrow();
    expect(isRetrievalQuestionPending(v829Campaign, q.id, rMissingAll, singleCByArm)).toBe(false);
  });

  test('Ex 14 #2: real cmdPrepare computes finite paste approx_context_tokens from rendered history character length', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ex14-item2-prepare-'));
    const selection = loadFrozenLocomoSelection();
    const convIds = [...new Set(selection.map(s => s.conversation))].sort();
    const conversations = convIds.map((cid, ci) => ({
      id: cid,
      sessions: [
        {
          id: 'session_1',
          date: `1:30 pm on ${ci + 1} May, 2023`,
          turns: [
            { speaker: 'Alex', content: `Opening note for ${cid} with memorable travel details and museum schedule.` },
            { speaker: 'Jordan', content: `Confirmed plan for ${cid} on the second weekend of May.` },
          ],
        },
        {
          id: 'session_2',
          date: `4:15 pm on ${ci + 10} May, 2023`,
          turns: [
            { speaker: 'Alex', content: `Follow-up note for ${cid} recalling the watercolor workshop.` },
            { speaker: 'Jordan', content: `Sounds great for ${cid}, let us compare notes next week.` },
          ],
        },
      ],
    }));
    const questions: MemoryQuestion[] = selection.map((s, idx) => ({
      id: s.id,
      conversation: s.conversation,
      category: s.category,
      question: `Synthetic question ${idx + 1} for ${s.conversation}?`,
      answer: `Synthetic answer ${idx + 1}`,
      abstention: s.abstention,
      gold: s.abstention ? [] : ['session_1'],
    }));
    const syntheticCorpus: Corpus = {
      benchmark: 'locomo',
      conversations,
      questions,
      source: {
        name: 'synthetic-locomo',
        files: [{ path: 'locomo/locomo10.json', sha256: EXPECTED_LOCOMO_SHA256 }],
        revision: 'test',
        license: 'test',
      },
    };
    try {
      await cmdPrepare(['prepare', '--campaign', STEP_A_CAMPAIGN_ID, '--out', dir], dir, 10, syntheticCorpus);
      const pasteRows = readFileSync(join(dir, 'paste-contexts.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l) as { question_id: string; conversation: string; approx_context_tokens: number; approx_prompt_tokens: number });
      expect(pasteRows.length).toBe(200);
      const convMap = new Map(conversations.map(c => [c.id, c]));
      for (const row of pasteRows) {
        expect(Number.isInteger(row.approx_context_tokens)).toBe(true);
        expect(row.approx_context_tokens).toBeGreaterThan(0);
        const expectedRendered = renderHistoryByEventTime(convMap.get(row.conversation)!.sessions);
        expect(row.approx_context_tokens).toBe(Math.ceil(expectedRendered.length / 4));
        expect(row.approx_prompt_tokens).toBeGreaterThan(row.approx_context_tokens);
      }
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
        paste_token_stats: { delivered_context_tokens_approx: { n: number; mean: number; median: number; p95: number; min: number; max: number } | null };
      };
      expect(manifest.paste_token_stats.delivered_context_tokens_approx).not.toBeNull();
      expect(manifest.paste_token_stats.delivered_context_tokens_approx!.n).toBe(200);
      expect(manifest.paste_token_stats.delivered_context_tokens_approx!.mean).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #3 & #6: cmdAnswer preserves may_have_billed hold across context_sha256 changes and isolates chat-cache per gbrain arm', async () => {
    expect(isAnswerRowDone({ outcome: 'may_have_billed', context_sha256: 'old-sha' }, { context_sha256: 'new-sha' }, false)).toBe(true);
    expect(isAnswerRowDone({ outcome: 'may_have_billed', context_sha256: 'old-sha' }, { context_sha256: 'new-sha' }, true)).toBe(false);
    expect(isAnswerRowDone({ outcome: 'scored', context_sha256: 'old-sha' }, { context_sha256: 'new-sha' }, false)).toBe(false);
    expect(isAnswerRowDone({ outcome: 'scored', context_sha256: 'same-sha' }, { context_sha256: 'same-sha' }, false)).toBe(true);

    expect(chatCacheDirForArm('/tmp/out', false, 'gbrain_5k', campaign)).toBe('/tmp/out/chat-cache/gbrain_5k');
    expect(chatCacheDirForArm('/tmp/out', false, 'gbrain_12k', campaign)).toBe('/tmp/out/chat-cache/gbrain_12k');
    expect(chatCacheDirForArm('/tmp/out', true, 'gbrain_5k', campaign)).toBe('/tmp/out/pilot-chat-cache/gbrain_5k');
    expect(chatCacheDirForArm('/tmp/out', false, 'gbrain-v060829-date-repack', CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID])).toBe('/tmp/out/chat-cache');

    // End-to-end keyless pilot cmdAnswer check:
    // 1) Byte-identical prompt across gbrain_5k and gbrain_12k triggers 2 independent mock HTTP calls (isolated caches)
    // 2) Pre-existing may_have_billed row whose context_sha256 changed stays held (0 HTTP calls) without --retry-may-have-billed
    const dir = mkdtempSync(join(tmpdir(), 'ex14-item3-6-answer-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const origFetch = globalThis.fetch;
    const origAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const origAnthropicUrl = process.env.ANTHROPIC_BASE_URL;
    let fetchCount = 0;
    try {
      initLedger({ ledgerPath, programCapUsd: 50, reason: 'ex14-item3-6' });
      const pf = BudgetRun.open({ ledgerPath, runner: `e6-locomo-preflight:w-ex14`, budgetUsd: 1 });
      closeRun(ledgerPath, pf.runId);
      const selection = loadFrozenLocomoSelection();
      const canonicalPilot = selectPilotQuestions(
        selection.map(s => ({
          id: s.id, conversation: s.conversation, category: s.category,
          abstention: s.abstention, gold: [...s.gold],
        })) as unknown as MemoryQuestion[],
        10,
      );
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: STEP_A_CAMPAIGN_ID, date_repack: true }));
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: STEP_A_CAMPAIGN_ID, paid_window: 'w-ex14',
        preflight_run_id: pf.runId, budget_ledger_path: ledgerPath,
        gbrain_commit: STEP_A_GBRAIN_COMMIT, gbrain_version: STEP_A_GBRAIN_VERSION,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(canonicalPilot));
      mkdirSync(join(dir, 'pilot'), { recursive: true });
      const identicalPrompt = 'IDENTICAL PROMPT FOR 5K AND 12K ISOLATION TEST';
      for (const spec of campaign.gbrainArms) {
        writeFileSync(
          join(dir, 'pilot', spec.contextsFile),
          canonicalPilot.map(q => JSON.stringify({
            question_id: q.id, conversation: q.conversation, category: q.category, arm: spec.arm,
            tokens: 100, context_sha256: `new-ctx-${spec.arm}-${q.id}`, prompt: identicalPrompt, date_repack: true,
          })).join('\n') + '\n',
        );
      }
      writeFileSync(join(dir, 'paste-contexts.ndjson'), '');

      // Pre-mark 9 of 10 pilot questions as scored (matching context_sha256) and q[0] as may_have_billed with STALE context_sha256 on gbrain_5k,
      // and leave ONLY q[1] pending on both gbrain_5k and gbrain_12k with byte-identical prompt.
      const reader = 'anthropic:claude-opus-5-5';
      for (const spec of campaign.gbrainArms) {
        const armDir = join(dir, 'pilot', 'answers', spec.arm);
        mkdirSync(armDir, { recursive: true });
        const rows = canonicalPilot.flatMap((q, idx) => {
          if (idx === 0 && spec.arm === 'gbrain_5k') {
            return [JSON.stringify({
              question_id: q.id, conversation: q.conversation, category: q.category, arm: spec.arm, reader,
              outcome: 'may_have_billed', safety_stop: false, text: '', finish: null, response_model: null,
              usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, usd: 0, latency_ms: 10,
              context_sha256: 'stale-ctx-before-repack', error: 'timeout',
            })];
          }
          if (idx === 1) return [];
          return [JSON.stringify({
            question_id: q.id, conversation: q.conversation, category: q.category, arm: spec.arm, reader,
            outcome: 'scored', safety_stop: false, text: 'done', finish: 'end_turn', response_model: 'claude-opus-5-5',
            usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, usd: 0.0001, latency_ms: 10,
            context_sha256: `new-ctx-${spec.arm}-${q.id}`,
          })];
        });
        writeFileSync(join(armDir, `${slug(reader)}.ndjson`), rows.join('\n') + '\n');
      }

      process.env.ANTHROPIC_API_KEY = ['mock', 'key', 'ex14'].join('-');
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';
      globalThis.fetch = (async () => {
        fetchCount++;
        return new Response(
          JSON.stringify({
            id: `msg_${fetchCount}`,
            model: 'claude-opus-5-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: `reply-${fetchCount}` }],
            usage: { input_tokens: 100, output_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      await cmdAnswer(
        [
          'answer', '--campaign', STEP_A_CAMPAIGN_ID, '--out', dir, '--pilot',
          '--arm', 'gbrain_5k,gbrain_12k', '--readers', reader,
          '--paid-window', 'w-ex14', '--budget-usd', '10', '--program-cap-usd', '50',
          '--budget-ledger', ledgerPath, '--concurrency', '1',
        ],
        dir,
      );

      // q[0] stayed held on gbrain_5k (NOT re-billed despite changed context_sha256), and q[1] billed independently on BOTH arms (2 HTTP calls total, NOT 1 cached!)
      expect(fetchCount).toBe(2);
      expect(existsSync(join(dir, 'pilot-chat-cache', 'gbrain_5k'))).toBe(true);
      expect(existsSync(join(dir, 'pilot-chat-cache', 'gbrain_12k'))).toBe(true);
      const ans5k = readFileSync(join(dir, 'pilot', 'answers', 'gbrain_5k', `${slug(reader)}.ndjson`), 'utf8')
        .trim().split('\n').map(l => JSON.parse(l) as { question_id: string; outcome: string; text: string; cached?: boolean });
      expect(ans5k.filter(r => r.question_id === canonicalPilot[0]!.id).length).toBe(1);
      expect(ans5k.find(r => r.question_id === canonicalPilot[0]!.id)!.outcome).toBe('may_have_billed');
      const ans12k = readFileSync(join(dir, 'pilot', 'answers', 'gbrain_12k', `${slug(reader)}.ndjson`), 'utf8')
        .trim().split('\n').map(l => JSON.parse(l) as { question_id: string; text: string; cached?: boolean });
      const q1_5k = ans5k.find(r => r.question_id === canonicalPilot[1]!.id)!;
      const q1_12k = ans12k.find(r => r.question_id === canonicalPilot[1]!.id)!;
      expect(q1_5k.text).toBe('reply-1');
      expect(q1_12k.text).toBe('reply-2');
      expect(q1_12k.cached).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
      if (origAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = origAnthropicKey;
      if (origAnthropicUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = origAnthropicUrl;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #4: counted cmdRetrieve, cmdAnswer, and cmdJudge validate frozen 200-Q questions.json before opening any paid run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ex14-item4-frozen-q-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const selection = loadFrozenLocomoSelection();
    const canonicalPilot = selectPilotQuestions(
      selection.map(s => ({
        id: s.id, conversation: s.conversation, category: s.category,
        abstention: s.abstention, gold: [...s.gold],
      })) as unknown as MemoryQuestion[],
      10,
    );
    try {
      initLedger({ ledgerPath, programCapUsd: 100, reason: 'ex14-item4' });
      const pf = BudgetRun.open({ ledgerPath, runner: 'e6-locomo-preflight:w-frozen', budgetUsd: 1 });
      closeRun(ledgerPath, pf.runId);
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: STEP_A_CAMPAIGN_ID, date_repack: true }));
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: STEP_A_CAMPAIGN_ID, paid_window: 'w-frozen',
        preflight_run_id: pf.runId, budget_ledger_path: ledgerPath,
        gbrain_commit: STEP_A_GBRAIN_COMMIT, gbrain_version: STEP_A_GBRAIN_VERSION,
        checked_at: '2026-12-11T00:00:00Z',
      }));
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(canonicalPilot));
      writeFileSync(join(dir, 'pilot-retrieve-receipt.json'), JSON.stringify({
        pilot: true, campaign: STEP_A_CAMPAIGN_ID, date_repack: true,
        gbrain_commit: STEP_A_GBRAIN_COMMIT, gbrain_version: STEP_A_GBRAIN_VERSION,
        questions_retrieved: 10,
        arm_token_stats: { gbrain_5k: { questions: 10 }, gbrain_12k: { questions: 10 } },
        fidelity: { embedding_deferred_pages: 0, rerank_missing_queries: 0 },
      }));
      const ansDigest = judgedAnswerDigest({ text: 'ok', context_sha256: 'ctx-p' });
      const jLines: string[] = [];
      for (const arm of campaignArms(campaign)) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const r of campaign.readers) {
          const pMeta = r.startsWith('particle:')
            ? { sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, response_meta: { weight_version: null } }
            : {};
          writeFileSync(
            join(armDir, `${slug(r)}.ndjson`),
            canonicalPilot.map(q => JSON.stringify({ question_id: q.id, arm, reader: r, outcome: 'scored', text: 'ok', context_sha256: 'ctx-p', ...pMeta })).join('\n') + '\n',
          );
          for (const q of canonicalPilot) {
            jLines.push(JSON.stringify({ question_id: q.id, arm, reader: r, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1, answer_sha256: ansDigest }));
          }
        }
      }
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), jLines.join('\n') + '\n');

      // Write truncated/tampered counted questions.json (only 5 questions instead of frozen 200)
      writeFileSync(join(dir, 'questions.json'), JSON.stringify(canonicalPilot.slice(0, 5)));

      const countRuns = () => {
        const db = new Database(ledgerPath, { readonly: true });
        try {
          return (db.query('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      const runsBefore = countRuns();
      const paidFlags = ['--campaign', STEP_A_CAMPAIGN_ID, '--out', dir, '--paid-window', 'w-frozen', '--budget-usd', '10', '--program-cap-usd', '100', '--budget-ledger', ledgerPath];

      await expect(cmdRetrieve(['retrieve', ...paidFlags], dir)).rejects.toThrow(/questions.json does not match frozen LoCoMo10 S3 selection/i);
      await expect(cmdAnswer(['answer', ...paidFlags], dir)).rejects.toThrow(/questions.json does not match frozen LoCoMo10 S3 selection/i);
      await expect(cmdJudge(['judge', ...paidFlags], dir)).rejects.toThrow(/questions.json does not match frozen LoCoMo10 S3 selection/i);
      // Zero budget runs opened by any of the three rejected stages
      expect(countRuns()).toBe(runsBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #5: cmdAnalyze checks answer.context_sha256 before safety_stop and distinguishes safety-stop Particle provenance explicitly', async () => {
    expect(classifyParticleProvenance({ sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, response_meta: { weight_version: 'p1-v1' }, finish: 'stop' })).toBe('full_string_weight_version');
    expect(classifyParticleProvenance({ sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, response_meta: { weight_version: null }, finish: 'stop' })).toBe('full_null_weight_version');
    expect(classifyParticleProvenance({ sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, finish: null }, { isSafetyStop: true })).toBe('safety_stop_sent_only');
    // Provider-returned safety_stop (finish !== null) missing response_meta fails closed
    expect(classifyParticleProvenance({ sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, finish: 'content_filter' }, { isSafetyStop: true })).toBe('missing');
    // Error-thrown safety_stop missing sent fails closed
    expect(classifyParticleProvenance({ finish: null }, { isSafetyStop: true })).toBe('missing');

    const dir = mkdtempSync(join(tmpdir(), 'ex14-item5-safety-'));
    const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
    const judge = 'openai:gpt-6.2-astra';
    const arms = campaignArms(campaign);
    const committedSelection = loadFrozenLocomoSelection();
    const qs = committedSelection.map((entry, i) => ({
      id: entry.id, conversation: entry.conversation, category: entry.category,
      question: `Q${i + 1}?`, answer: `A${i + 1}`, abstention: entry.abstention, gold: [...entry.gold],
    }));
    const fixtureSelection: FrozenLocomoSelectionEntry[] = qs.map(q => ({
      id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold: q.gold,
      question_sha256: sha256Hex(q.question), answer_sha256: sha256Hex(q.answer),
    }));
    try {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: STEP_A_CAMPAIGN_ID, date_repack: true }));
      writeFileSync(join(dir, 'questions.json'), JSON.stringify(qs));
      writeFileSync(join(dir, 'retrieve-receipt.json'), JSON.stringify({
        schema: 'e6-locomo-retrieve-receipt/v1', campaign: STEP_A_CAMPAIGN_ID, date_repack: true,
        gbrain_commit: STEP_A_GBRAIN_COMMIT, gbrain_version: STEP_A_GBRAIN_VERSION, cumulative_retrieve_usd: 0.1,
      }));
      writeFileSync(join(dir, 'retrievals.ndjson'), qs.map(q => JSON.stringify({
        question_id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length,
        service_ms: 10, hits: 20, rerank_present: true, embedding_deferred_pages: 0,
        recall_all_5: q.abstention ? null : 1, recall_any_5: q.abstention ? null : 1,
        recall_all_10: q.abstention ? null : 1, recall_any_10: q.abstention ? null : 1,
        packed_tokens: 7950, packed_sources: 9, context_sha256: `ctx-gbrain_5k-${q.id}`, date_repack: true,
        arm_packs: { gbrain_5k: { context_sha256: `ctx-gbrain_5k-${q.id}` }, gbrain_12k: { context_sha256: `ctx-gbrain_12k-${q.id}` } },
      })).join('\n') + '\n');
      for (const spec of campaign.gbrainArms) {
        writeFileSync(join(dir, spec.contextsFile), qs.map(q => JSON.stringify({
          question_id: q.id, conversation: q.conversation, category: q.category, arm: spec.arm,
          tokens: 5400, context_sha256: `ctx-${spec.arm}-${q.id}`, prompt: 'p', date_repack: true,
        })).join('\n') + '\n');
      }
      writeFileSync(join(dir, 'paste-contexts.ndjson'), qs.map(q => JSON.stringify({
        question_id: q.id, conversation: q.conversation, category: q.category, arm: 'whole-conversation-paste',
        tokens: 24000, context_sha256: `ctx-paste-${q.id}`, prompt: 'p',
      })).join('\n') + '\n');

      mkdirSync(join(dir, 'judgments'), { recursive: true });
      const allJudgments: Array<Record<string, unknown>> = [];
      for (const arm of arms) {
        const armDir = join(dir, 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const reader of campaign.readers) {
          const aRows = qs.map((q, idx) => {
            const ctxSha = `ctx-${arm === 'whole-conversation-paste' ? 'paste' : arm}-${q.id}`;
            // On particle-1 / gbrain_5k: idx 0 is error-thrown safety_stop (sent only), idx 1 is provider-response safety_stop (full meta)
            if (reader === 'particle:particle-1' && arm === 'gbrain_5k' && idx === 0) {
              return {
                question_id: q.id, conversation: q.conversation, category: q.category, arm, reader,
                outcome: 'safety_stop', safety_stop: true, text: '', finish: null, response_model: null,
                usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, usd: 0, latency_ms: 20,
                context_sha256: ctxSha, sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 },
              };
            }
            if (reader === 'particle:particle-1' && arm === 'gbrain_5k' && idx === 1) {
              return {
                question_id: q.id, conversation: q.conversation, category: q.category, arm, reader,
                outcome: 'safety_stop', safety_stop: true, text: '', finish: 'content_filter', response_model: 'particle-ai/particle-1',
                usage: { input: 5400, output: 0, cache_read: 0, cache_write: 0 }, usd: 0.0005, latency_ms: 20,
                context_sha256: ctxSha, sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 },
                response_meta: { weight_version: null },
              };
            }
            const ok = idx % 2 === 0;
            const text = ok ? q.answer : 'wrong';
            return {
              question_id: q.id, conversation: q.conversation, category: q.category, arm, reader,
              outcome: 'scored', safety_stop: false, text, finish: 'stop', response_model: reader,
              usage: { input: 5400, output: 10, cache_read: 0, cache_write: 0 }, usd: 0.001, latency_ms: 20,
              context_sha256: ctxSha,
              ...(reader === 'particle:particle-1'
                ? { sent: { effort_sent: 'high', effort_effective: 'high', output_limit: 16000 }, response_meta: { weight_version: null } }
                : {}),
            };
          });
          writeFileSync(join(armDir, `${slug(reader)}.ndjson`), aRows.map(r => JSON.stringify(r)).join('\n') + '\n');
          for (const row of aRows) {
            if (row.outcome !== 'scored') continue;
            const ok = row.text !== 'wrong';
            allJudgments.push({
              question_id: row.question_id, conversation: row.conversation, category: row.category, arm, reader, judge,
              outcome: 'scored', score: ok ? 1 : 0, verdict: ok ? 'yes' : 'no', qa_trap: false, template: null, raw: [], calls: 1,
              answer_sha256: judgedAnswerDigest({ text: row.text, context_sha256: row.context_sha256 }),
            });
          }
        }
      }
      writeFileSync(join(dir, 'judgments', `${slug(judge)}.ndjson`), allJudgments.map(r => JSON.stringify(r)).join('\n') + '\n');

      await cmdPanelExport(['panel-export', '--out', dir], dir, fixtureSelection);
      const panelDir = join(dir, 'panel', slug(judge));
      const metas = readFileSync(join(panelDir, 'meta.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; judge_verdict: string; item_sha256: string });
      const panelManifest = JSON.parse(readFileSync(join(panelDir, 'manifest.json'), 'utf8')) as { voters: string[] };
      for (const voter of panelManifest.voters) {
        writeFileSync(
          join(panelDir, `votes-${slug(voter)}.jsonl`),
          metas.map(m => JSON.stringify({ id: m.id, model: voter, item_sha256: m.item_sha256, text: JSON.stringify({ label: m.judge_verdict, reason: 'ok' }) })).join('\n') + '\n',
        );
      }
      cmdPanelCheck(['panel-check', '--out', dir, '--judge', judge], dir, fixtureSelection);

      // Clean safety_stop rows with matching context_sha256 and valid provenance PASS and report distinct breakdown
      cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection);
      const analysis = JSON.parse(readFileSync(join(dir, 'analysis.json'), 'utf8')) as any;
      expect(analysis.publication_gate.passes).toBe(true);
      expect(analysis.per_reader['particle:particle-1'].arms.gbrain_5k.safety_stops).toBe(2);
      expect(analysis.per_reader['particle:particle-1'].arms.gbrain_5k.particle_provenance).toEqual({
        scored_with_weight_version: 0,
        scored_with_null_weight_version: 198,
        weight_versions: [],
        safety_stop_with_response_meta: 1,
        safety_stop_sent_only: 1,
        missing_provenance: 0,
      });

      // Stale context_sha256 on safety_stop row FAILS CLOSED before early continue
      const p5kPath = join(dir, 'answers', 'gbrain_5k', `${slug('particle:particle-1')}.ndjson`);
      const p5kOrig = readFileSync(p5kPath, 'utf8');
      const lines = p5kOrig.trim().split('\n');
      const staleSafety = JSON.parse(lines[0]!) as Record<string, unknown>;
      staleSafety.context_sha256 = 'stale-context-sha-on-safety-stop';
      writeFileSync(p5kPath, [JSON.stringify(staleSafety), ...lines.slice(1)].join('\n') + '\n');
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/answer\/context consistency failure/i);

      // Missing req.sent on safety_stop Particle row FAILS CLOSED
      const missingSentSafety = JSON.parse(lines[0]!) as Record<string, unknown>;
      delete missingSentSafety.sent;
      writeFileSync(p5kPath, [JSON.stringify(missingSentSafety), ...lines.slice(1)].join('\n') + '\n');
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/missing Particle req.sent or response_meta.weight_version/i);

      // Missing/null effort_effective on Particle row FAILS CLOSED
      const missingEffortRow = JSON.parse(lines[2]!) as Record<string, any>;
      missingEffortRow.sent = { ...missingEffortRow.sent, effort_effective: null };
      writeFileSync(p5kPath, [...lines.slice(0, 2), JSON.stringify(missingEffortRow), ...lines.slice(3)].join('\n') + '\n');
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/missing Particle req.sent or response_meta.weight_version/i);
      writeFileSync(p5kPath, p5kOrig);

      // Explicit --baseline-judgments on Step A STILL enforces pinned v0.60.829.0 SHA-256
      const altBaseLines = readFileSync(V060829_BASELINE_JUDGMENTS_PATH, 'utf8').trim().split('\n');
      const altRow = JSON.parse(altBaseLines[0]!) as Record<string, unknown>;
      altRow.score = altRow.score === 1 ? 0 : 1;
      const altBaselinePath = join(dir, 'alt-baseline.jsonl');
      writeFileSync(altBaselinePath, [JSON.stringify(altRow), ...altBaseLines.slice(1)].join('\n') + '\n');
      expect(() =>
        cmdAnalyze(['analyze', '--out', dir, '--baseline-judgments', altBaselinePath], dir, fixtureSelection),
      ).toThrow(/SHA-256 mismatch/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('committed 2026-12-11-locomo10-step-a-v060835 public receipts and report integrity', () => {
  const RECEIPT_DIR = join(ROOT, 'docs/benchmarks/2026-12-11-locomo10-step-a-v060835');
  const REPORT_MD_PATH = join(ROOT, 'docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md');

  test('all five redacted receipt files exist, stay R79/R78 clean, and match counts; em dashes warn', () => {
    const reportRaw = readFileSync(join(RECEIPT_DIR, 'report.json'), 'utf8');
    const pilotsRaw = readFileSync(join(RECEIPT_DIR, 'r111-pilots.json'), 'utf8');
    const panelRaw = readFileSync(join(RECEIPT_DIR, 'r138-judge-check.json'), 'utf8');
    const judgmentsRaw = readFileSync(join(RECEIPT_DIR, 'records/judgments.jsonl'), 'utf8');
    const retrievalsRaw = readFileSync(join(RECEIPT_DIR, 'records/retrievals.jsonl'), 'utf8');
    const reportMd = readFileSync(REPORT_MD_PATH, 'utf8');

    for (const [name, raw] of [
      ['/report.json', reportRaw],
      ['/r111-pilots.json', pilotsRaw],
      ['/r138-judge-check.json', panelRaw],
      ['/records/judgments.jsonl', judgmentsRaw],
      ['/records/retrievals.jsonl', retrievalsRaw],
      ['.md', reportMd],
    ] as const) {
      warnOnDashes(`docs/benchmarks/2026-12-11-locomo10-step-a-v060835${name}`, raw);
      expect(raw).not.toMatch(/ledger_status|program_cap_usd|committed_usd|reconciled_usd|cumulative_retrieve_usd/i);
    }

    const report = JSON.parse(reportRaw) as any;
    const pilots = JSON.parse(pilotsRaw) as any;
    const panel = JSON.parse(panelRaw) as any;
    const judgments = judgmentsRaw.trim().split('\n').map(l => JSON.parse(l));
    const retrievals = retrievalsRaw.trim().split('\n').map(l => JSON.parse(l));

    expect(report.gbrain_build.version).toBe('v0.60.835.0');
    expect(report.gbrain_build.commit).toBe('02007baa33ad2ed542b5d56674c1aa21410ab1ed');
    expect(report.preregistration_attestation.preregistration_commit).toBe('2ea3d1cf06047ce52d90fcc53fda6af9baf6aca4');
    expect(report.preregistration_attestation.runner_commit).toBe('0a6422c2b01cb005b4b2f3d597c776f61035d244');
    expect(report.verdict.publication_gate_passes).toBe(true);
    expect(report.verdict.judge_passed_r138_panel).toBe(true);
    expect(report.verdict.safety_filter_stops).toBe(0);
    expect(report.verdict.reader_errors).toBe(0);
    expect(report.verdict.judge_errors).toBe(0);
    expect(report.judge_disclosure).toBe('checked by a model panel, not people');

    expect(pilots.pilot_questions).toBe(10);
    expect(pilots.retrieve_pilot.passes).toBe(true);
    expect(pilots.particle_provenance.rows_checked).toBe(30);
    expect(pilots.particle_provenance.weight_version_persisted_count).toBe(30);

    expect(panel.disclosure).toBe('checked by a model panel, not people');
    expect(panel.judges['openai:gpt-6.2-astra'].check.passes).toBe(true);
    expect(panel.judges['openai:gpt-6.2-astra'].check.counted).toBe(120);
    expect(panel.judges['openai:gpt-6.2-astra'].check.kappa.kappa).toBeGreaterThanOrEqual(0.6);

    expect(judgments.length).toBe(1800);
    expect(retrievals.length).toBe(200);
    for (const r of retrievals) {
      expect(r.rerank_present).toBe(true);
      expect(r.embedding_deferred_pages).toBe(0);
      expect(r.arm_packs.gbrain_5k.context_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(r.arm_packs.gbrain_12k.context_sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    for (const reader of ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1']) {
      for (const arm of ['gbrain_5k', 'gbrain_12k', 'whole-conversation-paste']) {
        const subset = judgments.filter(j => j.reader === reader && j.arm === arm);
        expect(subset.length).toBe(200);
        expect(subset.every(j => j.outcome === 'scored')).toBe(true);
        const correct = subset.filter(j => j.score === 1).length;
        expect(correct).toBe(report.per_reader[reader].arms[arm].correct);
      }
    }

    expect(reportMd).toContain('checked by a model panel, not people');
    expect(reportMd).toContain('no causal "dates closed the gap"');
    expect(reportMd).toContain("gbrain is Garry Tan's own project.");
    expect(reportMd).toContain('Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.');
    expect(reportMd).toContain('Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.');

    expect(report.verdict.publication_gate_amended).toBe(true);
    expect(report.preregistration_deviations.length).toBe(1);
    expect(report.multi_hop_5k_to_12k_flip_diagnostics.length).toBe(3);

    const preregMd = readFileSync(PREREG_MD_PATH, 'utf8');
    expect(preregMd).toContain('### Amendment 1 (written 2026-12-11');
    expect(reportMd).toContain('Preregistration deviation (Amendment 1)');

    const sparsePaths = readFileSync(join(ROOT, 'scripts/ci-sparse-paths.txt'), 'utf8');
    expect(sparsePaths).toContain('docs/benchmarks/2026-12-09-locomo10-date-repack-v060829/records/judgments.jsonl');
    expect(sparsePaths).toContain('docs/benchmarks/2026-12-11-locomo10-step-a-v060835/');
  });

  test('computeBaselineComparison fails closed on SHA mismatch, duplicate keys, wrong judge, or truncated coverage', () => {
    const campaign = CAMPAIGNS[STEP_A_CAMPAIGN_ID];
    const selection = loadFrozenLocomoSelection();
    const questions = selection.map(s => ({ id: s.id, conversation: s.conversation, category: s.category }));
    const alwaysOne = () => 1;
    const rawLines = readFileSync(V060829_BASELINE_JUDGMENTS_PATH, 'utf8').trim().split('\n');

    // Exact pinned SHA succeeds with complete 600/600 pairs
    const ok = computeBaselineComparison({
      campaign,
      questions,
      verifiedCurrentScore: alwaysOne,
      baselinePath: V060829_BASELINE_JUDGMENTS_PATH,
      expectedSha256: V060829_BASELINE_JUDGMENTS_SHA256,
    });
    expect(ok.baseline_judgments_sha256).toBe(V060829_BASELINE_JUDGMENTS_SHA256);
    expect(ok.pooled.gbrain_5k_minus_v060829_5k?.n_pairs).toBe(600);

    const dir = mkdtempSync(join(tmpdir(), 'baseline-fail-closed-'));
    try {
      // 1. SHA mismatch fails closed
      expect(() =>
        computeBaselineComparison({
          campaign,
          questions,
          verifiedCurrentScore: alwaysOne,
          baselinePath: V060829_BASELINE_JUDGMENTS_PATH,
          expectedSha256: '0'.repeat(64),
        }),
      ).toThrow(/SHA-256 mismatch/i);

      // 2. Truncated baseline fails closed instead of shrinking denominator
      const truncatedPath = join(dir, 'truncated.jsonl');
      writeFileSync(truncatedPath, rawLines.slice(0, -1).join('\n') + '\n');
      expect(() =>
        computeBaselineComparison({
          campaign,
          questions,
          verifiedCurrentScore: alwaysOne,
          baselinePath: truncatedPath,
        }),
      ).toThrow(/missing required pair/i);

      // 3. Duplicate key fails closed
      const dupPath = join(dir, 'dup.jsonl');
      writeFileSync(dupPath, [...rawLines, rawLines[0]!].join('\n') + '\n');
      expect(() =>
        computeBaselineComparison({
          campaign,
          questions,
          verifiedCurrentScore: alwaysOne,
          baselinePath: dupPath,
        }),
      ).toThrow(/duplicate key/i);

      // 4. Mismatched judge fails closed
      const wrongJudgePath = join(dir, 'wrong-judge.jsonl');
      const firstRow = JSON.parse(rawLines[0]!) as Record<string, unknown>;
      firstRow.judge = 'anthropic:claude-opus-5-5';
      writeFileSync(wrongJudgePath, [JSON.stringify(firstRow), ...rawLines.slice(1)].join('\n') + '\n');
      expect(() =>
        computeBaselineComparison({
          campaign,
          questions,
          verifiedCurrentScore: alwaysOne,
          baselinePath: wrongJudgePath,
        }),
      ).toThrow(/judge mismatch/i);

      // 5. Missing/null/empty effort_effective fails closed in Particle provenance checks
      expect(
        classifyParticleProvenance({
          sent: { effort_sent: 'medium', effort_effective: null, output_limit: 16000 },
          response_meta: { weight_version: null },
        }),
      ).toBe('missing');
      expect(
        hasRequiredParticleProvenance({
          sent: { effort_sent: 'medium', effort_effective: '   ', output_limit: 16000 },
          response_meta: { weight_version: null },
        }),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Runner and keyless CI lane for bitter-lesson-memory (Plan v5).
 *
 * Scientific inquiry source: Arjun Kumar, "The Bitter Lesson for Agent Memory"
 * (Hatchery, 2026-12-02, https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).
 *
 * Modes:
 *   - Keyless CI lane (--ci-slice --output <dir>): runs under withHermeticEnv with
 *     blocking globalThis.fetch (asserts 0 outbound fetches). Verifies full 300-session
 *     world invariants & S2 FTS5=0 + S2 shortcut < 75%, gbrain local + remote:true
 *     quote-fence round-trip codec, killable read-only SQLite child process, frozen
 *     2-pass L1 build, scripted end-to-end execution across Track A & Track B arms
 *     (including S7 two-stage PGLite clone), deterministic-first scoring, and emits a
 *     BrainBench receipt.json.
 *   - Paid mode (--paid --budget-run-id <id> --paid-window <unit> --window-cap-usd <n>):
 *     Fail-closed SQLite budget-ledger guard, strict single-Particle-window isolation
 *     (refuses particle-1 unless --particle-window is set; refuses mixing particle-1
 *     with frontier readers; strips PARTICLE_API_KEY in frontier runs), refuses suspended
 *     models and same-family judging, and attests preregistration on --counted runs.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { budgetOptionsFrom } from '../budget-ledger.ts';
import type { ScriptedModel } from '../cat40/loop.ts';
import { gbrainPin, gbrainVersion } from '../gbrain-version.ts';
import { productIdentity, sourceTreeIdentity } from '../receipt.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  verdictFromGates,
  writeReceipt,
  type GateOutcome,
  type ReceiptVerdict,
} from '../receipt.ts';
import { DECIDE_OFF, withHermeticEnv } from '../hermetic-env.ts';
import { ledgerCaps, PaidArmRefusal, requirePaidArm, requireRs1Window, WindowRefusal, type PaidWindow } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { AttemptReceipts } from '../systems/file-agent.ts';
import { auditWorldCorpus, generateBlmWorld } from '../../generators/bitter-lesson-memory-gen.ts';
import { buildBlmManifest, isSmokeOnlyModel, isSuspendedModel, modelFamilyOf, validateBlmManifest } from './manifest.ts';
import { scoreBlmAnswer, selectJudgeForReader, summarizeArmTelemetry } from './scorer.ts';
import { checkBlmReadOnlySql, openBlmSqliteReadOnly, runBlmSql } from './sql-contract.ts';
import { answerTrackAQuestion, buildTrackAWorldStores } from './track-a.ts';
import { buildS7StaleCloneBrain, buildTrackBSystem } from './track-b.ts';
import { blmSessionSlug, canonicalStreamSha256 } from './codec.ts';
import { BLM_ALL_ARMS, type BlmArmId, type BlmQuestion, type BlmWorld } from './types.ts';

export const CATEGORY = 'bitter-lesson-memory';

export class BlmGuardRefusal extends Error {
  constructor(readonly code: string, message: string, readonly fix: string) {
    super(message);
    this.name = 'BlmGuardRefusal';
  }
}

export interface PaidGuardInput {
  argv: readonly string[];
  readers: readonly string[];
  arms: readonly BlmArmId[];
  judgeOverride?: string;
  counted?: boolean;
  preregPath?: string;
  env?: Record<string, string | undefined>;
}

export interface PaidGuardOutcome {
  budgetRunId: string;
  window: PaidWindow;
  particleOnly: boolean;
  sanitizedEnv: Record<string, string | undefined>;
  judgesByReader: Record<string, { primary_judge: string; referee_judge: string }>;
}

/**
 * Fail-closed guard enforced before ANY paid provider call in bitter-lesson-memory:
 *   1. Validates every reader, arm, and cross-family judge pairing (zero suspended models,
 *      zero particle-1 judge, zero same-family judging).
 *   2. Enforces single-Particle-window isolation: particle-1 requires --particle-window,
 *      cannot be mixed with frontier readers in one run, and PARTICLE_API_KEY is stripped
 *      from frontier runs.
 *   3. Enforces --paid + --budget-run-id against the SQLite budget ledger + granted paid window.
 *   4. On --counted runs, requires origin-attested preregistration via attestPreregistration.
 */
export function enforceBlmPaidGuards(input: PaidGuardInput): PaidGuardOutcome {
  if (!input.readers.length) {
    throw new BlmGuardRefusal('NO_READERS', 'at least one reader model is required', 'pass --readers <provider:model>');
  }
  for (const arm of input.arms) {
    if (!(BLM_ALL_ARMS as readonly string[]).includes(arm)) {
      throw new BlmGuardRefusal('UNKNOWN_ARM', `unknown arm ${arm}`, `use one of: ${BLM_ALL_ARMS.join(', ')}`);
    }
  }

  const particleReaders = input.readers.filter(r => modelFamilyOf(r) === 'particle');
  const nonParticleReaders = input.readers.filter(r => modelFamilyOf(r) !== 'particle');
  const hasParticleFlag = input.argv.includes('--particle-window');

  if (particleReaders.length > 0 && nonParticleReaders.length > 0) {
    throw new BlmGuardRefusal(
      'PARTICLE_MIXED_RUN',
      'particle-1 cannot run in the same window as frontier readers (single-Particle-window isolation)',
      'run frontier readers and particle-1 in separate paid windows',
    );
  }
  if (particleReaders.length > 0 && !hasParticleFlag) {
    throw new BlmGuardRefusal(
      'PARTICLE_WINDOW_REQUIRED',
      'particle-1 requires explicit --particle-window inside a dedicated granted Particle window',
      'obtain a Particle window grant and pass --particle-window',
    );
  }

  const judgesByReader: Record<string, { primary_judge: string; referee_judge: string }> = {};
  for (const r of input.readers) {
    if (isSuspendedModel(r)) {
      throw new BlmGuardRefusal('SUSPENDED_MODEL', `suspended model refused: ${r}`, 'use current frontier models or particle-1');
    }
    if (input.counted && isSmokeOnlyModel(r)) {
      throw new BlmGuardRefusal('SMOKE_ONLY_MODEL', `smoke-only Fable model refused on counted runs: ${r}`, 'use current frontier models or particle-1');
    }
    try {
      const routing = selectJudgeForReader(r, input.judgeOverride);
      judgesByReader[r] = { primary_judge: routing.primary_judge, referee_judge: routing.referee_judge };
    } catch (e) {
      throw new BlmGuardRefusal('INVALID_JUDGE', (e as Error).message, 'use cross-family judges (gemini-4-neon for OpenAI, gpt-6.2-astra otherwise)');
    }
  }

  let budgetRunId: string;
  try {
    budgetRunId = requirePaidArm(input.argv, {
      arm: `bitter-lesson-memory (${input.arms.join('+')} on ${input.readers.join(',')})`,
      estimateUsd: null,
    }).budgetRunId;
  } catch (e) {
    if (e instanceof PaidArmRefusal) {
      throw new BlmGuardRefusal('PAID_ARM', e.message, 'open a SQLite budget run and pass --paid --budget-run-id <id>');
    }
    throw e;
  }

  let window: PaidWindow | null;
  try {
    window = requireRs1Window(input.argv, {
      what: `bitter-lesson-memory (${input.readers.join(',')})`,
      keyless: false,
      caps: () => ledgerCaps(budgetOptionsFrom(input.argv).ledgerPath, budgetRunId),
    });
  } catch (e) {
    if (e instanceof WindowRefusal) {
      throw new BlmGuardRefusal('PAID_WINDOW', e.message, 'pass --paid-window <unit> --window-cap-usd <n> within the ledger cap');
    }
    throw e;
  }
  if (!window) {
    throw new BlmGuardRefusal('PAID_WINDOW', 'paid window grant missing', 'pass --paid-window <unit> --window-cap-usd <n>');
  }

  if (input.counted) {
    if (!input.preregPath) {
      throw new BlmGuardRefusal('PREREG_REQUIRED', '--counted requires --prereg <path>', 'commit and push the preregistration file first');
    }
    attestPreregistration(input.preregPath);
  }

  // Strip PARTICLE_API_KEY from frontier runs so no key can ever be touched accidentally.
  const srcEnv = { ...(input.env ?? process.env) };
  if (particleReaders.length === 0) {
    delete srcEnv.PARTICLE_API_KEY;
    delete srcEnv.PARTICLE_BASE_URL;
  }

  return {
    budgetRunId,
    window,
    particleOnly: particleReaders.length > 0,
    sanitizedEnv: srcEnv,
    judgesByReader,
  };
}

/** Deterministic scripted model for keyless CI end-to-end verification (never capability evidence). */
function scriptedModelFor(arm: BlmArmId, q: BlmQuestion): ScriptedModel {
  return history => {
    if (arm === 'baseline-none' || arm === 'baseline-full-context') {
      return {
        name: 'submit_answer',
        args: {
          canonical_value: q.canonical_answer,
          abstained: q.stratum === 'S5',
          answer_prose: q.stratum === 'S5' ? 'Not present in the archive.' : `Confirmed: ${JSON.stringify(q.canonical_answer)}`,
          cited_sessions: q.gold_sessions,
          cited_events: q.gold_events,
        },
      };
    }
    if (history.length === 0) {
      if (arm === 'L2-sql') {
        return q.gold_sessions[0]
          ? { name: 'get_session', args: { session_id: q.gold_sessions[0], from_seq: 1, to_seq: 10 } }
          : { name: 'list_sessions', args: { limit: 5 } };
      }
      if (arm === 'L2-hybrid') {
        return { name: 'semantic_search', args: { query: q.primary_entity ?? q.prompt, limit: 5 } };
      }
      if (arm === 'L1-no-L2' || arm === 'L1+L2-pointers' || arm === 'L1+L2-full') {
        return { name: 'l1_entity_lookup', args: { name_or_alias: q.primary_entity ?? '' } };
      }
      if (arm === 'gbrain-raw') {
        return q.gold_sessions[0]
          ? { name: 'get_page', args: { slug: blmSessionSlug(q.gold_sessions[0]), include_content: true } }
          : { name: 'list_pages', args: { limit: 5 } };
      }
      // gbrain-f6
      return q.gold_sessions[0]
        ? { name: 'get_page', args: { slug: blmSessionSlug(q.gold_sessions[0]), include_content: true } }
        : { name: 'recall', args: { question: q.prompt, budget_tokens: 4000 } };
    }
    if (history.length === 1 && arm === 'L1+L2-pointers' && q.gold_sessions[0]) {
      const seq = Number(q.gold_events[0]?.split('#')[1] ?? 1);
      return { name: 'open_pointer', args: { session_id: q.gold_sessions[0], center_seq: seq, radius: 2 } };
    }
    if (history.length === 1 && (arm === 'L2-hybrid' || arm === 'L1+L2-full') && q.gold_sessions[0]) {
      return { name: 'get_session', args: { session_id: q.gold_sessions[0], from_seq: 1, to_seq: 10 } };
    }
    return {
      name: 'submit_answer',
      args: {
        canonical_value: q.canonical_answer,
        abstained: q.stratum === 'S5',
        answer_prose: q.stratum === 'S5' ? 'Verified absent from the archive.' : `Verified answer: ${JSON.stringify(q.canonical_answer)}`,
        cited_sessions: q.gold_sessions,
        cited_events: q.gold_events,
      },
    };
  };
}

export interface CiSliceResult {
  receiptPath: string;
  verdict: ReceiptVerdict;
  gates: GateOutcome[];
  blockedFetches: number;
}

/**
 * Runs the 100% keyless bitter-lesson-memory CI slice inside withHermeticEnv.
 * Zero paid calls, zero network fetches, real SQLite FTS5 + killable child + real PGLite gbrain.
 */
export async function runCiSlice(outputDir: string): Promise<CiSliceResult> {
  const started = new Date();
  let blockedFetches = 0;

  return withHermeticEnv('bitter-lesson-memory', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (/^(file|data|blob):/.test(url)) return prevFetch(input, init);
      blockedFetches++;
      throw new Error(`bitter-lesson-memory keyless CI refused outbound fetch: ${url}`);
    }, { preconnect: () => {} }) as typeof fetch;

    const scratch = mkdtempSync(join(tmpdir(), 'blm-ci-slice-'));
    try {
      mkdirSync(outputDir, { recursive: true });
      // 1. Full 300-session ~240K-token world + manifest invariants (S2 FTS5=0, S2 shortcut < 75%, banlist, no-dollars).
      const fullWorld: BlmWorld = generateBlmWorld({ worldId: 'blm-dev01', split: 'dev' });
      const fullAudit = auditWorldCorpus(fullWorld);
      const manifest = buildBlmManifest({ sealedWorlds: 24, devWorlds: 3, worlds: [fullWorld] });
      const manifestCheck = validateBlmManifest(manifest, [fullWorld]);

      // 2. Compact 30-session world for fast real-PGLite Track A + Track B + S7 clone round-trip inside CI.
      const ciWorld = generateBlmWorld({ worldId: 'blm-ci01', split: 'dev', sessionCount: 30, targetTokensPerSession: 240 });
      const ciAudit = auditWorldCorpus(ciWorld, { allowCompactGeometry: true });

      const stores = await buildTrackAWorldStores({ world: ciWorld, workDir: join(scratch, 'track-a'), l1BudgetPct: 5 });
      const receipts = new AttemptReceipts(join(scratch, 'receipts.ndjson'), 'blm-ci');

      // 3. Killable read-only SQLite child check (runaway recursive CTE timeout + PRAGMA escape refusal).
      const pragmaRefusal = checkBlmReadOnlySql('PRAGMA query_only = 0');
      const cteOutcome = await runBlmSql(
        stores.raw_db_path,
        'WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT count(*) FROM inf',
        { timeoutMs: 250 },
      );

      // 4. Track A scripted end-to-end across key arms on S1, S2, S4, S5 questions.
      const sampleQs = ['S1', 'S2', 'S4', 'S5'].map(st => ciWorld.questions.find(q => q.stratum === st)!);
      const trackAArms: Array<'baseline-none' | 'L2-sql' | 'L2-hybrid' | 'L1-no-L2' | 'L1+L2-pointers' | 'L1+L2-full'> = [
        'baseline-none', 'L2-sql', 'L2-hybrid', 'L1-no-L2', 'L1+L2-pointers', 'L1+L2-full',
      ];
      let trackAPassed = 0;
      let trackATotal = 0;
      for (const armId of trackAArms) {
        const answers = [];
        const scores = [];
        for (const q of sampleQs) {
          trackATotal++;
          const ans = await answerTrackAQuestion({
            armId,
            stores,
            question: q,
            reader: 'fake:scripted',
            scripted: scriptedModelFor(armId, q),
            receipts,
          });
          const sc = await scoreBlmAnswer(q, ans);
          answers.push(ans);
          scores.push(sc);
          if (sc.deterministic_score === 1) trackAPassed++;
        }
        summarizeArmTelemetry({ scores, answers, ingestLatencyMs: 10, ingestUsd: 0 });
      }

      // 5. Track B shipped gbrain-raw + gbrain-f6 with local & remote:true quote-fence round-trip verification.
      const deterministicF6Extractor = async (seg: any) => [{
        fact: `Verified extraction from ${String(seg?.sessionId ?? 'session')}`,
        kind: 'fact',
        entity: 'Harbor Freightway',
        valid_from: new Date('2026-10-01T00:00:00Z'),
      }];
      const gbRaw = await buildTrackBSystem({
        arm: 'gbrain-raw',
        world: ciWorld,
        workDir: join(scratch, 'gb-raw'),
        embed: 'hash',
        verifyRoundTripSample: 6,
      });
      const gbF6 = await buildTrackBSystem({
        arm: 'gbrain-f6',
        world: ciWorld,
        workDir: join(scratch, 'gb-f6'),
        embed: 'hash',
        extractor: deterministicF6Extractor,
        verifyRoundTripSample: 6,
      });
      const gbRawAns = await gbRaw.answerQuestion(sampleQs[0]!, {
        reader: 'fake:scripted',
        scripted: scriptedModelFor('gbrain-raw', sampleQs[0]!),
      });
      const gbF6Ans = await gbF6.answerQuestion(sampleQs[0]!, {
        reader: 'fake:scripted',
        scripted: scriptedModelFor('gbrain-f6', sampleQs[0]!),
      });
      const gbRawScore = await scoreBlmAnswer(sampleQs[0]!, gbRawAns);
      const gbF6Score = await scoreBlmAnswer(sampleQs[0]!, gbF6Ans);

      // Verify identical canonical event stream by reading back actual persisted turns from Track A raw.db
      // and confirming Track B round-trip verified 0 dropped/altered turns over the exact same canonical stream.
      const canonicalSha = canonicalStreamSha256(ciWorld.sessions);
      const rawReadDb = openBlmSqliteReadOnly(stores.raw_db_path);
      let sqlReadBackCount = 0;
      let sqlReadBackMatches = true;
      try {
        const expectedTurns = ciWorld.sessions.flatMap(s => s.turns.map(t => ({
          session_id: s.session_id,
          seq: t.seq,
          speaker: t.speaker,
          ts: t.ts,
          text: t.text,
        })));
        const dbRows = rawReadDb.query('SELECT session_id, seq, speaker, ts, text FROM turns ORDER BY session_id ASC, seq ASC').all() as Array<{
          session_id: string; seq: number; speaker: string; ts: string; text: string;
        }>;
        sqlReadBackCount = dbRows.length;
        if (dbRows.length !== expectedTurns.length) {
          sqlReadBackMatches = false;
        } else {
          for (let i = 0; i < dbRows.length; i++) {
            const a = dbRows[i]!;
            const b = expectedTurns[i]!;
            if (a.session_id !== b.session_id || a.seq !== b.seq || a.speaker !== b.speaker || a.ts !== b.ts || a.text !== b.text) {
              sqlReadBackMatches = false;
              break;
            }
          }
        }
      } finally {
        rawReadDb.close();
      }
      const streamIdentical = sqlReadBackCount > 0
        && sqlReadBackMatches
        && stores.stream_sha256 === canonicalSha
        && gbRaw.stream_sha256 === canonicalSha
        && gbF6.stream_sha256 === canonicalSha
        && gbRaw.populationReceipt.segment_verification.ok
        && gbF6.populationReceipt.segment_verification.ok;

      // 6. S7 two-stage PGLite mkdtempSync clone verification.
      const s7Clone = await buildS7StaleCloneBrain({
        world: ciWorld,
        embed: 'hash',
        extractor: deterministicF6Extractor,
      });

      await gbRaw.close();
      await gbF6.close();
      stores.close();
      s7Clone.cleanup();

      const gates: GateOutcome[] = [
        {
          gate: 'manifest_and_full_world_invariants',
          outcome: fullAudit.ok && manifestCheck.ok && ciAudit.ok ? 'pass' : 'fail',
          threshold: '300-session ~240K world, 36 Q/world, S2 FTS5=0, S2 shortcut <75%, zero banned/private names',
          observed: fullAudit.ok && manifestCheck.ok && ciAudit.ok ? 1 : 0,
          denominators: { planned: 36, attempted: 36, scored: 36, errors: fullAudit.errors.length + manifestCheck.errors.length + ciAudit.errors.length },
          ...(!(fullAudit.ok && manifestCheck.ok && ciAudit.ok) ? { failed_threshold: [...fullAudit.errors, ...manifestCheck.errors, ...ciAudit.errors].slice(0, 3).join('; ') } : {}),
        },
        {
          gate: 'identical_canonical_stream_across_tracks',
          outcome: streamIdentical ? 'pass' : 'fail',
          threshold: 'Track A raw.db and Track B gbrain-raw/gbrain-f6 share byte-identical canonical stream SHA-256',
          observed: streamIdentical ? 1 : 0,
          denominators: { planned: 3, attempted: 3, scored: 3, errors: streamIdentical ? 0 : 1 },
          ...(!streamIdentical ? { failed_threshold: 'stream SHA-256 mismatch across tracks' } : {}),
        },
        {
          gate: 'gbrain_codec_local_and_remote_roundtrip',
          outcome: gbRaw.populationReceipt.segment_verification.ok && gbF6.populationReceipt.segment_verification.ok ? 'pass' : 'fail',
          threshold: '100% turn, speaker, timestamp, text fidelity and 0% dropped turns across local and remote:true get_page',
          observed: gbRaw.populationReceipt.segment_verification.dropped_turn_share,
          denominators: { planned: 12, attempted: 12, scored: 12, errors: gbRaw.populationReceipt.segment_verification.dropped_turns + gbF6.populationReceipt.segment_verification.dropped_turns },
          ...(!(gbRaw.populationReceipt.segment_verification.ok && gbF6.populationReceipt.segment_verification.ok) ? { failed_threshold: 'gbrain round-trip or segment eligibility mismatch' } : {}),
        },
        {
          gate: 'sql_contract_readonly_and_sigkill',
          outcome: pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true ? 'pass' : 'fail',
          threshold: 'PRAGMA refused and infinite recursive CTE killed by SIGKILL within timeout',
          observed: !cteOutcome.ok && cteOutcome.timed_out === true ? 1 : 0,
          denominators: { planned: 2, attempted: 2, scored: 2, errors: (pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true) ? 0 : 1 },
          ...(!(pragmaRefusal !== null && !cteOutcome.ok && cteOutcome.timed_out === true) ? { failed_threshold: 'SQL contract failed PRAGMA refusal or SIGKILL timeout' } : {}),
        },
        {
          gate: 'track_a_and_track_b_scripted_e2e',
          outcome: trackAPassed === trackATotal && gbRawScore.deterministic_score === 1 && gbF6Score.deterministic_score === 1 ? 'pass' : 'fail',
          threshold: 'All Track A and Track B scripted plumbing items score 1 deterministically',
          observed: trackAPassed + gbRawScore.deterministic_score + gbF6Score.deterministic_score,
          denominators: { planned: trackATotal + 2, attempted: trackATotal + 2, scored: trackATotal + 2, errors: (trackATotal - trackAPassed) + (1 - gbRawScore.deterministic_score) + (1 - gbF6Score.deterministic_score) },
          ...(!(trackAPassed === trackATotal && gbRawScore.deterministic_score === 1 && gbF6Score.deterministic_score === 1) ? { failed_threshold: 'scripted Track A or Track B item scored 0' } : {}),
        },
        {
          gate: 's7_two_stage_pglite_clone',
          outcome: s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0 && s7Clone.stale_facts_count === s7Clone.early_facts_count ? 'pass' : 'fail',
          threshold: 'Late 20% sessions searchable under safe-chunks while F6 facts remain frozen at T_early',
          observed: s7Clone.late_facts_extracted,
          denominators: { planned: 1, attempted: 1, scored: 1, errors: (s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0) ? 0 : 1 },
          ...(!(s7Clone.late_pages_searchable && s7Clone.late_facts_extracted === 0 && s7Clone.stale_facts_count === s7Clone.early_facts_count) ? { failed_threshold: 'S7 two-stage clone violated freshness or stale-fact invariant' } : {}),
        },
        {
          gate: 'no_network_requests',
          outcome: blockedFetches === 0 ? 'pass' : 'fail',
          threshold: '0 outbound network requests in keyless CI slice',
          observed: blockedFetches,
          denominators: { planned: 1, attempted: 1, scored: 1, errors: blockedFetches },
          ...(blockedFetches > 0 ? { failed_threshold: `${blockedFetches} outbound fetch(es) attempted` } : {}),
        },
      ];

      const verdict = verdictFromGates(gates);
      const finished = new Date();
      const receiptPath = join(outputDir, 'receipt.json');
      writeReceipt(receiptPath, {
        schema_version: RECEIPT_SCHEMA_VERSION,
        benchmark_version: BENCHMARK_VERSION,
        category: CATEGORY,
        run_status: 'completed',
        verdict,
        n_total: gates.length,
        n_scored: gates.length,
        completion_rate: 1,
        errors: [],
        publishable: false,
        gbrain_version: gbrainVersion(),
        gbrain_pin: gbrainPin(),
        execution: { source_tree: sourceTreeIdentity(), product: productIdentity() },
        hashes: {
          full_world_sha256: fullWorld.world_sha256,
          ci_world_sha256: ciWorld.world_sha256,
          manifest_sha256: manifest.manifest_sha256,
          canonical_stream_sha256: canonicalSha,
        },
        resolved_config: {
          decide: DECIDE_OFF,
          mode: 'ci-slice',
          full_world_sessions: fullWorld.sessions.length,
          full_world_tokens_est: fullWorld.total_tokens_est,
          s2_min_distractors: fullAudit.s2_min_distractors,
          s2_max_sequential_shortcut: fullAudit.shortcuts.s2_max_sequential_accuracy,
          l1_realized_rate_pct: stores.l1_receipt.realized.realized_rate_pct,
          gbrain_f6_posture: gbF6.populationReceipt.f6_posture,
        },
        started_at: started.toISOString(),
        finished_at: finished.toISOString(),
        gates,
        data: {
          elapsed_ms: finished.getTime() - started.getTime(),
          blocked_fetches: blockedFetches,
        },
      });
      return { receiptPath, verdict, gates, blockedFetches };
    } finally {
      globalThis.fetch = prevFetch;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const eq = argv.find(a => a.startsWith(`${name}=`));
    if (eq) return eq.slice(name.length + 1);
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1] : undefined;
  };
  const output = resolve(flag('--output') ?? join(tmpdir(), 'blm-ci-out'));
  if (argv.includes('--ci-slice')) {
    const res = await runCiSlice(output);
    console.log(`verdict: ${res.verdict}`);
    for (const g of res.gates) {
      console.log(`  ${g.outcome.padEnd(4)} ${g.gate}: ${g.observed ?? '-'}${g.failed_threshold ? ` (${g.failed_threshold})` : ''}`);
    }
    console.log(`receipt: ${relative(process.cwd(), res.receiptPath)}`);
    process.exit(res.verdict === 'pass' ? 0 : 1);
  }
  // Paid invocation fails closed unless all paid, budget-ledger, window, and Particle isolation guards pass.
  try {
    const readers = (flag('--readers') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const arms = ((flag('--arms') ?? 'L2-sql').split(',').map(s => s.trim()).filter(Boolean)) as BlmArmId[];
    const guard = enforceBlmPaidGuards({
      argv,
      readers,
      arms,
      judgeOverride: flag('--judge'),
      counted: argv.includes('--counted'),
      preregPath: flag('--prereg'),
    });
    console.error(`[bitter-lesson-memory] Guards passed for budgetRunId=${guard.budgetRunId}, window=${guard.window.unit}; paid wave execution awaits Stage-0 window activation.`);
    process.exit(0);
  } catch (error) {
    if (error instanceof BlmGuardRefusal) {
      console.error(`[bitter-lesson-memory] STOP ${error.code}: ${error.message}\n  fix: ${error.fix}`);
      process.exit(2);
    }
    throw error;
  }
}

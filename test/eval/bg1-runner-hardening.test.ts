/**
 * Targeted keyless unit tests for the 5 deferred BG1 runner hardening fixes (GST-5849):
 * 1. panel-check.ts refuses unpinned bg1c2 custody when GBRAIN_EVALS_BG1C2_MANIFEST is omitted or unfilled.
 * 2. verdict.ts binds re-read contexts.ndjson SHA-256 and per-question context hashes per live unit, not arm-wide.
 * 3. verdict.ts publicPanelSummary explicitly projects numeric leaves from usage, counts, and failed_votes.
 * 4. verdict.ts and panel-check.ts reconcile the omitted failed-comparator (--left-out) path end-to-end.
 * 5. supply.ts fails closed on missing, unrecognized, conflicting, or mixed slot modes instead of defaulting to real.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supplyCheck } from '../../eval/custody/bg1/supply.ts';
import {
  CONFIRM_LOOK_N, CONFIRM_N, CONFIRM2_CONVERSATIONS, CONFIRM2_GATING_JUDGES, CONFIRM2_MANIFEST_REL,
  CONFIRM2_PANEL_EXCLUDE_FAMILIES, CONFIRM2_PANEL_MIN_DRAWN, CONFIRM2_PANEL_SCHEMA, CONFIRM2_SYSTEM_ARMS,
} from '../../eval/runner/bg1/confirm.ts';
import {
  defaultReadersForJudge, drawBg1Items, fingerprintReceiptDirs, main as panelMain, requiredArmsForLeftOut,
} from '../../eval/runner/bg1/panel-check.ts';
import { BG1_STRATA, BG1C2_DATASET, type Bg1Stratum } from '../../eval/runner/bg1/types.ts';
import {
  analyzeConfirm, bg1c2PanelProblems, confirmPilot, loadInput, lookConfirm, panelCheckProblems, publicPanelSummary,
  type WorldPlan,
} from '../../eval/runner/bg1/verdict.ts';
import type { MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import { instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import { answerId } from '../../eval/runner/memory-qa/records.ts';
import { OPUS, PARTICLE } from '../../eval/runner/q1/cells/bg1.ts';
import { BG1C2_GBRAIN_BUILD, BG1C2_PREREGISTRATION, BG1C2_REREAD_READERS, bg1c2RereadPlans, buildBG1C2Manifest } from '../../eval/runner/q1/cells/bg1c2.ts';
import { bg1c2JudgeOf, PER_READER_JUDGE_SETTINGS, type CellDefinition } from '../../eval/runner/q1/cells/definitions.ts';
import { frontierInstrumentId, runConfigText } from '../../eval/runner/q1/cell.ts';
import { rereadCellId } from '../../eval/runner/q1/reread-cell.ts';
import { PANEL_DISCLOSURE, panelFor } from '../../eval/runner/stats/panel.ts';

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const roots: string[] = [];
const scratch = (name: string) => { const d = mkdtempSync(join(tmpdir(), `bg1-harden-${name}-`)); roots.push(d); return d; };
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

function makeQuestions(worlds: readonly string[], perWorld = 8): MemoryQuestion[] {
  const qs: MemoryQuestion[] = [];
  for (const w of worlds) {
    for (let i = 0; i < perWorld; i++) {
      const stratum: Bg1Stratum = BG1_STRATA[i % BG1_STRATA.length]!;
      qs.push({
        id: `${w}-q${String(i + 1).padStart(2, '0')}`,
        conversation: w,
        question: `Question ${i + 1} in ${w}`,
        question_date: '2026-12-01',
        category: stratum,
        gold: ['s01'],
        abstention: false,
        answer: `val-${w}-${i + 1}`,
        bg1: {
          stratum,
          family: stratum.startsWith('s6') || stratum.startsWith('s7') || stratum.startsWith('s8') ? 'secondary' : 'primary',
          form: 'exact',
          slot: `e0.s${i % 4}`,
          gold_values: [`val-${w}-${i + 1}`],
          stale_values: [`old-${w}-${i + 1}`],
          decoy_values: [],
          ordered: stratum === 's8_history',
        },
      });
    }
  }
  return qs;
}

function writeUnit(
  root: string,
  def: CellDefinition,
  questions: readonly MemoryQuestion[],
  dataset: Record<string, unknown>,
  opts: {
    half?: 1 | 2 | null;
    schedSalt?: string;
    overrideContextsFileSha?: (reader: string, realSha: string) => string | null;
    omitSourceContexts?: boolean;
    extraSourceContextSha?: string;
    overrideConfigSha256s?: string[];
    overrideRereadAnswerCtxSha?: (reader: string, qId: string, realSha: string) => string;
    scoreFor?: (sys: string, q: MemoryQuestion) => number;
  } = {},
) {
  const arm = def.arms[0]!;
  const instrument = instrumentFor(def.canonical_instrument);
  const configText = runConfigText(def, arm, {
    instrument,
    dataset: dataset as never,
    scheduledSha: sha(`sched|${opts.schedSalt ?? questions.map(q => q.id).join(',')}`),
    limit: null,
  });
  const configSha = sha(configText);
  const worlds = [...new Set(questions.map(q => q.conversation))];
  const cellDir = join(root, 'cells', arm.cell_id);
  const runDir = join(root, 'runs', def.id);
  mkdirSync(cellDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(cellDir, 'run-config.json'), configText);

  const rowsLines: string[] = [];
  const ctxLines: string[] = [];
  const liveAnsLines: string[] = [];
  const liveJudgLines: string[] = [];
  const meterLines: string[] = [];
  const ctxShaByQ = new Map<string, string>();
  const scoreFn = opts.scoreFor ?? ((sys, q) => (sys === 'gbrain-defaults' ? 1 : (Number(q.id.slice(-2)) % 2)));

  for (const q of questions) {
    const prompt = `Evidence:\n${q.answer}\n\nQuestion: ${q.question}`;
    const cSha = sha(`${def.id}|${root}|${q.id}`);
    ctxShaByQ.set(q.id, cSha);
    rowsLines.push(JSON.stringify({ id: q.id, conversation: q.conversation, fill_rate: 1.0 }));
    ctxLines.push(JSON.stringify({ meta: { context_sha256: cSha }, prompt }));
    const aId = answerId(arm.cell_id, q.id, OPUS, 0);
    const sc = scoreFn(def.system, q);
    liveAnsLines.push(JSON.stringify({
      answer_id: aId, cell_id: arm.cell_id, realization_id: `real|${q.conversation}`, question_id: q.id, conversation: q.conversation,
      system: def.system, arm: arm.id, reader: OPUS, replicate: 0, effort: 'medium', context_sha256: cSha,
      text: sc >= 1 ? q.answer : 'wrong', provider_input_tokens: 1000, latency_ms: 100, outcome: 'scored',
      usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 },
    }));
    const j = bg1c2JudgeOf(OPUS);
    liveJudgLines.push(JSON.stringify({
      answer_id: aId, instrument_id: frontierInstrumentId(instrument.id, j), instrument_sha256: instrument.sha256,
      judge: j, judge_replicate: 0, temperature: 0, score: sc, parse_ok: true, raw_sha256: sha(`score-${sc}`),
      view: 'gating', outcome: 'scored', settings: PER_READER_JUDGE_SETTINGS, judge_versions: ['gpt-6.2-astra-2026-12'],
    }));
    meterLines.push(JSON.stringify({ phase: 'reader', key: `read:${aId.slice(0, 16)}`, usd: 0.05 }));
  }
  const ctxBody = ctxLines.join('\n') + '\n';
  const ctxFileSha = sha(ctxBody);
  writeFileSync(join(cellDir, 'rows.ndjson'), rowsLines.join('\n') + '\n');
  writeFileSync(join(runDir, 'contexts.ndjson'), ctxBody);
  writeFileSync(join(cellDir, 'answers.ndjson'), liveAnsLines.join('\n') + '\n');
  writeFileSync(join(cellDir, 'judgments.ndjson'), liveJudgLines.join('\n') + '\n');
  writeFileSync(join(runDir, 'meters.ndjson'), meterLines.join('\n') + '\n');
  writeFileSync(join(cellDir, 'receipt.json'), JSON.stringify({
    schema: 'gbrain-evals/q1-cell-receipt/v1',
    cell_id: arm.cell_id,
    run_cell: def.id,
    benchmark: def.benchmark,
    block: def.block,
    system: { kind: def.system, configuration: def.configuration },
    upstream: { keyless: false, paid_window: 'test-win' },
    config_sha256: configSha,
    run_status: 'complete',
    instrument: { id: instrument.id, sha256: instrument.sha256 },
    realizations: worlds.map(w => ({ conversation: w })),
    ingest: { wall_ms: { total: 600_000 * worlds.length } },
    spend: { total_usd: 2.0 * worlds.length, usd: { ingest: 1.0 * worlds.length, retrieval: 0.2 * worlds.length, background_tail: 0 } },
  }, null, 2));

  const plans = def.kept_units ? bg1c2RereadPlans([def]) : [];
  for (const reader of BG1C2_REREAD_READERS) {
    const plan = def.kept_units && opts.half ? plans.find(p => p.reader === reader && p.half === opts.half)! : null;
    const rrId = plan ? plan.id : rereadCellId(arm.cell_id, reader);
    const rrDir = join(root, 'cells', rrId);
    mkdirSync(rrDir, { recursive: true });
    const ansLines: string[] = [];
    const judgLines: string[] = [];
    const j = bg1c2JudgeOf(reader);
    for (const q of questions) {
      const realSha = ctxShaByQ.get(q.id)!;
      const cSha = opts.overrideRereadAnswerCtxSha ? opts.overrideRereadAnswerCtxSha(reader, q.id, realSha) : realSha;
      const aId = answerId(rrId, q.id, reader, 0);
      const sc = scoreFn(def.system, q);
      ansLines.push(JSON.stringify({
        answer_id: aId, cell_id: rrId, realization_id: `real|${q.conversation}`, question_id: q.id, conversation: q.conversation,
        system: def.system, arm: arm.id, reader, replicate: 0, effort: 'medium', context_sha256: cSha,
        text: sc >= 1 ? q.answer : 'wrong', provider_input_tokens: 1000, latency_ms: 100, outcome: 'scored',
        usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 },
      }));
      judgLines.push(JSON.stringify({
        answer_id: aId, instrument_id: frontierInstrumentId(instrument.id, j), instrument_sha256: instrument.sha256,
        judge: j, judge_replicate: 0, temperature: 0, score: sc, parse_ok: true, raw_sha256: sha(`score-${sc}`),
        view: 'gating', outcome: 'scored', settings: PER_READER_JUDGE_SETTINGS, judge_versions: [`${j.split(':')[1]}-2026-12`],
      }));
    }
    writeFileSync(join(rrDir, 'answers.ndjson'), ansLines.join('\n') + '\n');
    writeFileSync(join(rrDir, 'judgments.ndjson'), judgLines.join('\n') + '\n');
    const chosenFileSha = opts.overrideContextsFileSha ? opts.overrideContextsFileSha(reader, ctxFileSha) : ctxFileSha;
    const contextsArr = [
      { sha256: chosenFileSha, records: questions.length, arm_records: questions.length },
      ...(opts.extraSourceContextSha ? [{ sha256: opts.extraSourceContextSha, records: questions.length, arm_records: questions.length }] : []),
    ];
    writeFileSync(join(rrDir, 'receipt.json'), JSON.stringify({
      schema: 'gbrain-evals/q1-reread-receipt/v1',
      cell_id: rrId,
      benchmark: def.benchmark,
      block: def.block,
      system: { kind: def.system, configuration: def.configuration },
      reader,
      keyless: false,
      run_status: 'complete',
      dataset,
      source: {
        cell_id: arm.cell_id,
        system: def.system,
        config_sha256s: opts.overrideConfigSha256s ?? [configSha],
        ...(opts.omitSourceContexts ? {} : { contexts: contextsArr }),
      },
      ...(plan ? { half: { plan: plan.id, half: plan.half, units: plan.units } } : {}),
      instrument: { id: instrument.id, sha256: instrument.sha256 },
      spend: { reader_usd: 0.4 * worlds.length, judge_usd: 0.2 * worlds.length },
    }, null, 2));
  }
  return { configSha, ctxFileSha };
}

function makePanelCheck(
  judge: string,
  benchmark: 'bg1-dev' | 'bg1c2',
  fp: string,
  arms: readonly string[] = CONFIRM2_SYSTEM_ARMS,
  extra: Record<string, unknown> = {},
) {
  const exclude_families = [...(CONFIRM2_PANEL_EXCLUDE_FAMILIES[judge] ?? [])];
  const voters = panelFor(judge, 'family', { excludeFamilies: exclude_families, minFamilies: 3 }).map(v => v.model);
  return {
    report: {
      schema: CONFIRM2_PANEL_SCHEMA,
      preregistration: BG1C2_PREREGISTRATION,
      benchmark,
      source_fingerprint: fp,
      keyless: false,
      judge,
      readers: defaultReadersForJudge(judge),
      exclude_families,
      voters,
      items: CONFIRM2_PANEL_MIN_DRAWN,
      failed_votes: Object.fromEntries(voters.map(v => [v, 0])),
      per_arm: Object.fromEntries(arms.map(a => [a, { n: Math.floor(120 / arms.length) }])),
      check: { passes: true, counted: 120, drop_rate: 0.04, kappa: { kappa: 0.85 } },
      ...extra,
    },
    upstream: { keyless: false },
  };
}

describe('GST-5849 #1: panel-check refuses unpinned bg1c2 custody when GBRAIN_EVALS_BG1C2_MANIFEST is omitted or unfilled', () => {
  test('fails closed before opening custody files when manifest env is omitted or points to an unfilled manifest', async () => {
    const dir = scratch('item1');
    const setRoot = join(dir, 'bg1-custody-unpinned', 'set');
    const kept = ['bg1-101', 'bg1-102'];
    const qs = makeQuestions(kept, 24);
    for (const wid of kept) {
      const wDir = join(setRoot, 'worlds', wid);
      mkdirSync(wDir, { recursive: true });
      writeFileSync(join(wDir, 'world.json'), JSON.stringify({
        schema: 'gbrain-evals/bg1-world/v1', id: wid, renderer: 'gemini-3.8-flash',
        sessions: [{ id: 's01', day: -1, time: '10:00', turns: [{ speaker: 'user', content: 'Hello on [[D:-1]]' }, { speaker: 'assistant', content: 'Ok.' }] }],
      }));
      writeFileSync(join(wDir, 'questions.json'), JSON.stringify(qs.filter(q => q.conversation === wid).map(q => ({
        id: q.id, question: q.question, answer: q.answer, evidence_sessions: ['s01'], bg1: q.bg1,
      }))));
    }
    const receiptsDir = join(dir, 'receipts');
    const m = buildBG1C2Manifest();
    const dummyDataset = { revision: 'unfilled', files: [] };
    for (const c of m.cells) writeUnit(receiptsDir, c, qs, dummyDataset, { half: 1 });

    const logPath = join(dir, 'custody-access.jsonl');
    const unfilledManifestPath = join(dir, 'unfilled-manifest.json');
    writeFileSync(unfilledManifestPath, JSON.stringify({
      dataset: BG1C2_DATASET, status: 'unfilled', layout: 'test', note: 'unfilled', files: [], filled_at: null,
    }));

    const prev = {
      GBRAIN_EVALS_BG1C2_SOURCE: process.env.GBRAIN_EVALS_BG1C2_SOURCE,
      GBRAIN_EVALS_BG1C2_MANIFEST: process.env.GBRAIN_EVALS_BG1C2_MANIFEST,
      GBRAIN_EVALS_CUSTODY_LOG: process.env.GBRAIN_EVALS_CUSTODY_LOG,
      GBRAIN_EVALS_BG1_WORLD_END: process.env.GBRAIN_EVALS_BG1_WORLD_END,
    };
    process.env.GBRAIN_EVALS_BG1C2_SOURCE = setRoot;
    process.env.GBRAIN_EVALS_CUSTODY_LOG = logPath;
    process.env.GBRAIN_EVALS_BG1_WORLD_END = '2026-11-29';
    try {
      // Omitted manifest env must fail closed without touching custody files
      delete process.env.GBRAIN_EVALS_BG1C2_MANIFEST;
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', receiptsDir,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-omitted'),
      ])).rejects.toThrow('GBRAIN_EVALS_BG1C2_MANIFEST');
      expect(existsSync(logPath)).toBe(false);

      // Explicitly pointing at an unfilled manifest must also fail closed without touching custody files
      process.env.GBRAIN_EVALS_BG1C2_MANIFEST = unfilledManifestPath;
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', receiptsDir,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-unfilled'),
      ])).rejects.toThrow('unfilled manifest');
      expect(existsSync(logPath)).toBe(false);

      // Filled manifest whose hash or world_end differs from the receipts' dataset identity must fail closed
      const files = kept.flatMap(wid => ['world.json', 'questions.json'].map(f => ({
        path: `worlds/${wid}/${f}`,
        sha256: sha(readFileSync(join(setRoot, 'worlds', wid, f))),
      })));
      const filledPath = join(dir, 'filled-manifest.json');
      const filledBytes = JSON.stringify({
        dataset: BG1C2_DATASET, status: 'filled', layout: 'test', note: 'test', files,
        filled_at: '2026-12-06T00:00:00Z', kept, n_final: 40,
      });
      writeFileSync(filledPath, filledBytes);
      const filledSha = sha(filledBytes);
      process.env.GBRAIN_EVALS_BG1C2_MANIFEST = filledPath;
      // Receipts still carry dummyDataset (revision: unfilled) -> refused
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', receiptsDir,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-bad-receipt-ds'),
      ])).rejects.toThrow('dataset revision is unfilled');

      // Receipts pinned to a different manifest SHA -> refused
      const wrongManReceipts = join(dir, 'receipts-wrong-man');
      const wrongManDs = {
        name: 'BG1-C2 changing-facts set (minted in custody, world end 2026-11-29)',
        revision: 'deadbee',
        files: [{ path: CONFIRM2_MANIFEST_REL, sha256: sha('other-mint') }, ...files],
      };
      for (const c of m.cells) writeUnit(wrongManReceipts, c, qs, wrongManDs, { half: 1 });
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', wrongManReceipts,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-wrong-man'),
      ])).rejects.toThrow('does not match loaded BG1-C2 manifest');

      // Receipts pinned to matching manifest SHA but different world_end -> refused
      const wrongEndReceipts = join(dir, 'receipts-wrong-end');
      const wrongEndDs = {
        name: 'BG1-C2 changing-facts set (minted in custody, world end 2026-11-22)',
        revision: filledSha.slice(0, 7),
        files: [{ path: CONFIRM2_MANIFEST_REL, sha256: filledSha }, ...files],
      };
      for (const c of m.cells) writeUnit(wrongEndReceipts, c, qs, wrongEndDs, { half: 1 });
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', wrongEndReceipts,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-wrong-end'),
      ])).rejects.toThrow('differs from receipt world end');

      // Receipts lacking any parseable world end fail closed (no silent skip)
      const missingEndReceipts = join(dir, 'receipts-missing-end');
      const missingEndDs = { name: 'BG1-C2 no date', revision: filledSha.slice(0, 7), files: [{ path: CONFIRM2_MANIFEST_REL, sha256: filledSha }, ...files] };
      for (const c of m.cells) writeUnit(missingEndReceipts, c, qs, missingEndDs, { half: 1 });
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', missingEndReceipts,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-missing-end'),
      ])).rejects.toThrow('differs from receipt world end missing');

      // Tampered adjacent run-config.json whose digest does not match receipt.config_sha256 fails closed
      const tamperedReceipts = join(dir, 'receipts-tampered-cfg');
      const goodDs = { name: 'BG1-C2 changing-facts set (minted in custody, world end 2026-11-29)', revision: filledSha.slice(0, 7), files: [{ path: CONFIRM2_MANIFEST_REL, sha256: filledSha }, ...files] };
      for (const c of m.cells) writeUnit(tamperedReceipts, c, qs, goodDs, { half: 1 });
      const firstCellCfg = join(tamperedReceipts, 'cells', m.cells[0]!.arms[0]!.cell_id, 'run-config.json');
      writeFileSync(firstCellCfg, readFileSync(firstCellCfg, 'utf8') + ' ');
      await expect(panelMain([
        'items', '--benchmark', 'bg1c2', '--receipts', tamperedReceipts,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-tampered-cfg'),
      ])).rejects.toThrow('run-config.json sha256 does not match receipt.config_sha256');

      // bg1-dev pilot calibration also checks receipt world_end against GBRAIN_EVALS_BG1_WORLD_END
      const devReceipts = join(dir, 'receipts-dev-wrong-end');
      const qsDev1 = makeQuestions(['bg1-dev-01'], 64);
      const devWrongEndDs = { name: 'BG1 changing-facts dev worlds (world end 2026-11-22)', revision: 'repo', files: [] };
      for (const c of m.smoke_cells) writeUnit(devReceipts, c, qsDev1, devWrongEndDs);
      await expect(panelMain([
        'items', '--benchmark', 'bg1-dev', '--receipts', devReceipts,
        '--judge', 'openai:gpt-6.2-astra', '--total', '120', '--out', join(dir, 'out-dev-wrong-end'),
      ])).rejects.toThrow('differs from receipt world end 2026-11-22');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

describe('GST-5849 #2: verdict binds re-read contexts.ndjson SHA-256 per live unit', () => {
  const m = buildBG1C2Manifest();
  const kept40 = CONFIRM2_CONVERSATIONS.slice(0, CONFIRM_N);
  const manifestObj = { status: 'filled', dataset: BG1C2_DATASET, files: [], kept: kept40, n_final: CONFIRM_N };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
  const manifestSha = sha(manifestBytes);
  const dataset = { revision: 'filled', files: [{ path: CONFIRM2_MANIFEST_REL, sha256: manifestSha }] };
  const qs40 = makeQuestions(kept40, 4);
  const half1 = qs40.filter(q => kept40.slice(0, CONFIRM_LOOK_N).includes(q.conversation));
  const half2 = qs40.filter(q => kept40.slice(CONFIRM_LOOK_N).includes(q.conversation));
  const plans40 = new Map<string, WorldPlan>(kept40.map(w => [w, { entities: [{ id: 'e0', name: 'Entity Zero' }] }]));

  test('refuses cross-unit contexts.ndjson hash substitution within the same arm, missing source.contexts, and null entries', () => {
    const dir = scratch('item2-swap');
    const h1Dir = join(dir, 'h1');
    const h2Dir = join(dir, 'h2');
    const h2Shas = new Map<string, string>();
    for (const c of m.cells) {
      const res2 = writeUnit(h2Dir, c, half2, dataset, { half: 2 });
      h2Shas.set(c.id, res2.ctxFileSha);
    }
    // Half 1 re-read for particle-1 points source.contexts at Half 2's valid contexts.ndjson SHA-256 (same arm!)
    for (const c of m.cells) {
      writeUnit(h1Dir, c, half1, dataset, {
        half: 1,
        overrideContextsFileSha: (reader, realSha) => (reader === PARTICLE && c.system === 'gbrain-defaults' ? h2Shas.get(c.id)! : realSha),
      });
    }
    expect(() => loadInput([h1Dir, h2Dir], { set: 'BG1-C2' }, { questions: qs40, manifestBytes, plans: plans40 }))
      .toThrow('source contexts.ndjson sha256 list');

    // Missing source.contexts on BG1-C2 refuses
    const omitDir = join(dir, 'omit-ctx');
    for (const c of m.cells) {
      writeUnit(omitDir, c, half1, dataset, { half: 1, omitSourceContexts: c.system === 'gbrain-defaults' });
    }
    expect(() => loadInput([omitDir], { set: 'BG1-C2', look: true }, { questions: qs40, manifestBytes, plans: plans40 }))
      .toThrow('missing source contexts.ndjson sha256');

    // Null sha256 entry in source.contexts refuses
    const nullDir = join(dir, 'null-ctx');
    for (const c of m.cells) {
      writeUnit(nullDir, c, half1, dataset, {
        half: 1,
        overrideContextsFileSha: (reader, realSha) => (reader === PARTICLE && c.system === 'gbrain-defaults' ? null : realSha),
      });
    }
    expect(() => loadInput([nullDir], { set: 'BG1-C2', look: true }, { questions: qs40, manifestBytes, plans: plans40 }))
      .toThrow('missing or non-string');

    // Duplicate/extra source.contexts entry refuses
    const extraDir = join(dir, 'extra-ctx');
    for (const c of m.cells) {
      writeUnit(extraDir, c, half1, dataset, {
        half: 1,
        extraSourceContextSha: c.system === 'gbrain-defaults' ? h2Shas.get(c.id)! : undefined,
      });
    }
    expect(() => loadInput([extraDir], { set: 'BG1-C2', look: true }, { questions: qs40, manifestBytes, plans: plans40 }))
      .toThrow('source contexts.ndjson sha256 list');

    // confirmPilot also fails a BG1-C2 smoke row when source.contexts is omitted or has a null sha256
    const qsDev1 = makeQuestions(['bg1-dev-01'], 64);
    const devDataset = { revision: 'dev', files: [] };
    const pilotOmit = join(dir, 'pilot-omit');
    for (const c of m.smoke_cells) writeUnit(pilotOmit, c, qsDev1, devDataset, { omitSourceContexts: c.system === 'gbrain-defaults' });
    const pFp = fingerprintReceiptDirs([pilotOmit]);
    const validMint = {
      mode: 'real', status: 'pass', per_kept_world: 320, gemini_requests: 1600, kept: 5, limit: 504,
      slots: CONFIRM2_CONVERSATIONS.slice(0, 5).map(world => ({ world, kept: true, requests: 320 })),
    };
    const pilotRes = confirmPilot([pilotOmit], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 100, slotted_facts: 80, changing_slots: 20 },
      memoryCounts: { 'memory-bank': 80, 'extract-first': 80 },
      mintRate: validMint,
      judgeChecks: CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1-dev', pFp)),
    });
    expect(pilotRes.pass).toBe(false);
    expect(pilotRes.rows.find(r => r.row === 'gbrain')!.pass).toBe(false);
    expect(pilotRes.rows.find(r => r.row === 'memory-bank')!.pass).toBe(true);
  });
});

describe('GST-5849 #3: publicPanelSummary projects numeric leaves from usage, counts, and failed_votes', () => {
  test('strips non-numeric/nested injected fields while keeping valid numeric counts and usage intact', () => {
    const dirtyReport = {
      schema: CONFIRM2_PANEL_SCHEMA,
      judge: 'openai:gpt-6.2-astra',
      voters: ['anthropic:claude-opus-5-5', 'xai:grok-4.7'],
      failed_votes: {
        'anthropic:claude-opus-5-5': 0,
        'xai:grok-4.7': 1,
        CANARY_NUMERIC_FV_KEY: 99,
        leaked_error: 'CANARY_FAILED_VOTE_TEXT',
        nested_err: { raw: 'CANARY_NESTED' },
      },
      usage: {
        'anthropic:claude-opus-5-5': {
          votes: 120,
          input_tokens: 101532,
          output_tokens: 9621,
          CANARY_NUMERIC_USAGE_KEY: 7,
          raw_prompt: 'CANARY_USAGE_PROMPT',
          nested: { leak: 'CANARY_USAGE_NESTED' },
          bad_nan: Number.NaN,
        },
        CANARY_UNLISTED_VOTER: { votes: 1 },
        bogus_non_object: 'CANARY_TOP_USAGE',
      },
      check: {
        judge: 'openai:gpt-6.2-astra',
        voters: ['anthropic:claude-opus-5-5', 'xai:grok-4.7'],
        passes: true,
        counted: 120,
        failed_votes: { 'anthropic:claude-opus-5-5': 0, CANARY_CK_NUM_KEY: 2, leak: 'CANARY_CK_FV' },
        kappa: {
          n: 120,
          kappa: 0.93,
          ci95: [0.87, 0.99],
          po: 0.97,
          counts: [
            { label: 'correct', a: 68, b: 66, leaked_answer: 'CANARY_KAPPA_COUNT' },
            { label: 'not_correct', a: 52, b: 54, extra: { hidden: 'CANARY_OBJ' } },
            { label: 'CANARY_EVIL_LABEL', a: 1, b: 1 },
          ],
          refusal: null,
        },
      },
      per_arm: {
        'gbrain-defaults': {
          n: 40, agree: { leaked_obj: 'CANARY_AGREE_OBJ' }, judge_false_pos: 0, judge_false_neg: 0, error_rate: 0, kappa: 1, ci95: [1, 1],
          counts: [{ label: 'correct', a: 23, b: 23, secret: 'CANARY_ARM_COUNT' }],
          refusal: 'CANARY_BAD_REFUSAL',
        },
        CANARY_UNKNOWN_ARM: { n: 10, agree: 10 },
      },
      per_reader: {
        'anthropic:claude-opus-5-5': {
          n: 40, agree: 39, judge_false_pos: 0, judge_false_neg: 1, error_rate: 0.025, kappa: 0.95, ci95: [0.85, 1.0],
          counts: { correct: 22, not_correct: 18, CANARY_PRIVATE_HIST_KEY: 5, leaked_str: 'CANARY_OBJ_COUNT' },
          refusal: null,
        },
      },
      opus_self_vote_excluded: {
        excluded_voter: OPUS, active_voters: ['xai:grok-4.7', 'deepseek:deepseek-v4-pro'],
        total: 40, decided: 40, dropped: 0, drop_rate: 0, agree: 39, judge_false_pos: 0, judge_false_neg: 1,
        error_rate: 0.025, kappa: 0.95, ci95: [0.85, 1.0],
        counts: [{ label: 'correct', a: 21, b: 20, hidden_vote: 'CANARY_OPUS_SENS' }],
        refusal: null,
      },
    };

    const clean = publicPanelSummary(dirtyReport)!;
    const text = JSON.stringify(clean);
    expect(text).not.toContain('CANARY_');
    expect(clean.failed_votes).toEqual({ 'anthropic:claude-opus-5-5': 0, 'xai:grok-4.7': 1 });
    expect(clean.usage).toEqual({
      'anthropic:claude-opus-5-5': { votes: 120, input_tokens: 101532, output_tokens: 9621 },
    });
    expect((clean.check as Record<string, unknown>).failed_votes).toEqual({ 'anthropic:claude-opus-5-5': 0 });
    expect(((clean.check as Record<string, unknown>).kappa as Record<string, unknown>).counts).toEqual([
      { label: 'correct', a: 68, b: 66 },
      { label: 'not_correct', a: 52, b: 54 },
    ]);
    const gbrainArm = (clean.per_arm as Record<string, Record<string, unknown>>)['gbrain-defaults']!;
    expect(gbrainArm).not.toHaveProperty('agree');
    expect(gbrainArm).not.toHaveProperty('refusal');
    expect(clean.per_arm).not.toHaveProperty('CANARY_UNKNOWN_ARM');
    expect(gbrainArm.counts).toEqual([
      { label: 'correct', a: 23, b: 23 },
    ]);
    expect(((clean.per_reader as Record<string, Record<string, unknown>>)['anthropic:claude-opus-5-5']).counts).toEqual({
      correct: 22,
      not_correct: 18,
    });
    expect((clean.opus_self_vote_excluded as Record<string, unknown>).counts).toEqual([
      { label: 'correct', a: 21, b: 20 },
    ]);

    // Nested check.voters, check.failed_votes, and check.failures cannot self-allowlist or leak private strings
    const nestedPoison = {
      ...dirtyReport,
      check: {
        ...(dirtyReport.check as Record<string, unknown>),
        voters: ['anthropic:claude-opus-5-5', 'xai:grok-4.7', 'private:CANARY_NESTED_VOTER'],
        failed_votes: { 'anthropic:claude-opus-5-5': 0, 'private:CANARY_NESTED_VOTER': 1 },
        failures: ['CANARY_RAW_FAILURE_DETAIL'],
      },
    };
    const cleanNested = publicPanelSummary(nestedPoison)!;
    expect(JSON.stringify(cleanNested)).not.toContain('CANARY_');
    expect((cleanNested.check as Record<string, unknown>).failures).toEqual(['1 panel failure(s)']);
    const nestedProblems = panelCheckProblems({ report: nestedPoison, upstream: { keyless: false } }, 'bg1c2', 'a'.repeat(64));
    expect(nestedProblems.join(' ')).toContain('check.voters');
    expect(nestedProblems.join(' ')).toContain('check.failures');
    expect(nestedProblems.join(' ')).not.toContain('CANARY_');
  });
});

describe('GST-5849 #4: omitted failed-comparator path reconciles drawBg1Items and panelCheckProblems', () => {
  const m = buildBG1C2Manifest();
  const kept40 = CONFIRM2_CONVERSATIONS.slice(0, CONFIRM_N);
  const manifestObj = { status: 'filled', dataset: BG1C2_DATASET, files: [], kept: kept40, n_final: CONFIRM_N };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2));
  const manifestSha = sha(manifestBytes);
  const dataset = { revision: 'filled', files: [{ path: CONFIRM2_MANIFEST_REL, sha256: manifestSha }] };
  const qs40 = makeQuestions(kept40, 8);
  const half1 = qs40.filter(q => kept40.slice(0, CONFIRM_LOOK_N).includes(q.conversation));
  const half2 = qs40.filter(q => kept40.slice(CONFIRM_LOOK_N).includes(q.conversation));
  const plans40 = new Map<string, WorldPlan>(kept40.map(w => [w, { entities: [{ id: 'e0', name: 'Entity Zero' }] }]));

  test('omitting memory-bank allows 2-arm panel draw, lookConfirm, and analyzeConfirm while rejecting missing/unexpected arms', async () => {
    expect(requiredArmsForLeftOut({ 'memory-bank': 'pilot failed: 0 memories' })).toEqual(['gbrain-defaults', 'ext-extract-first']);
    expect(() => requiredArmsForLeftOut({ gbrain: 'cannot omit' })).toThrow("gbrain's row can't be left out");
    expect(() => requiredArmsForLeftOut({ 'memory-bank': 'a', 'extract-first': 'b' })).toThrow('both server rows are left out');

    const dir = scratch('item4-leftout');
    const h1Dir = join(dir, 'h1');
    const h2Dir = join(dir, 'h2');
    const activeCells = m.cells.filter(c => c.system !== 'ext-memory-bank');
    const scoreFor = (sys: string, q: MemoryQuestion) => {
      const idx = Number(q.id.slice(-2));
      const wIdx = kept40.indexOf(q.conversation);
      return sys === 'gbrain-defaults' ? (idx <= 7 + (wIdx % 2) ? 1 : 0) : (idx <= 4 + (wIdx % 2) ? 1 : 0);
    };
    for (const c of activeCells) {
      writeUnit(h1Dir, c, half1, dataset, { half: 1, scoreFor });
      writeUnit(h2Dir, c, half2, dataset, { half: 2, scoreFor });
    }

    const activeArms = ['gbrain-defaults', 'ext-extract-first'];
    // Default 3-arm drawBg1Items still fails closed when ext-memory-bank is absent
    expect(() => drawBg1Items({ receiptDirs: [h1Dir], judge: 'openai:gpt-6.2-astra', questions: half1, total: 120 }))
      .toThrow('missing ext-memory-bank');
    // Reconciled 2-arm drawBg1Items succeeds across gbrain + extract-first
    const drawn = drawBg1Items({
      receiptDirs: [h1Dir],
      judge: 'openai:gpt-6.2-astra',
      questions: half1,
      total: 120,
      requiredArms: activeArms,
    });
    expect(drawn.items).toHaveLength(120);
    expect(Object.keys(drawn.by_arm).sort()).toEqual(['ext-extract-first', 'gbrain-defaults']);

    // Default 3-arm panelCheckProblems still rejects 2-arm per_arm, while expectedArms accepts it and rejects extra omitted arm
    const h1Fp = fingerprintReceiptDirs([h1Dir]);
    const allFp = fingerprintReceiptDirs([h1Dir, h2Dir]);
    const twoArmH1 = CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1c2', h1Fp, activeArms));
    const twoArmAll = CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1c2', allFp, activeArms));
    const threeArmAll = CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1c2', allFp, CONFIRM2_SYSTEM_ARMS));

    expect(panelCheckProblems(twoArmH1[0]!, 'bg1c2', h1Fp).join(' ')).toContain('missing ext-memory-bank');
    expect(bg1c2PanelProblems(twoArmH1, 'bg1c2', h1Fp, activeArms)).toEqual([]);
    expect(bg1c2PanelProblems(threeArmAll, 'bg1c2', allFp, activeArms).join(' ')).toContain('omitted arm(s) ext-memory-bank');

    // Unknown private per_arm key is reported by count only and never leaks into analyzeConfirm descriptive text
    const poisonedPerArm = twoArmAll.map((c, idx) => idx === 0
      ? { ...c, report: { ...(c.report as Record<string, unknown>), per_arm: { ...((c.report as Record<string, any>).per_arm), CANARY_PRIVATE_ARM: { n: 5, agree: 5 } } } }
      : c);
    const poisonedProblems = bg1c2PanelProblems(poisonedPerArm, 'bg1c2', allFp, activeArms).join(' ');
    expect(poisonedProblems).toContain('1 unknown arm key(s)');
    expect(poisonedProblems).not.toContain('CANARY_PRIVATE_ARM');

    // End-to-end Half-1 look and 40-world final analysis pass cleanly with --left-out memory-bank
    const leftOut = { 'memory-bank': 'pilot failed: 0 stored memories' };
    const inputH1 = loadInput([h1Dir], { set: 'BG1-C2', look: true, leftOut: ['memory-bank'] }, { questions: qs40, manifestBytes, plans: plans40 });
    const look = lookConfirm(inputH1, { release: BG1C2_GBRAIN_BUILD.release, leftOut, judgeChecks: twoArmH1 });
    expect(look.left_out).toEqual([{ row: 'memory-bank', reason: leftOut['memory-bank'] }]);

    const inputAll = loadInput([h1Dir, h2Dir], { set: 'BG1-C2', leftOut: ['memory-bank'] }, { questions: qs40, manifestBytes, plans: plans40 });
    const final = analyzeConfirm(inputAll, { release: BG1C2_GBRAIN_BUILD.release, leftOut, judgeChecks: twoArmAll });
    expect(final.outcome.row).not.toBe(1);
    expect(final.left_out).toEqual([{ row: 'memory-bank', reason: leftOut['memory-bank'] }]);
    expect(final.comparisons.every(c => c.descriptive === null)).toBe(true);
    const poisonedFinal = analyzeConfirm(inputAll, { release: BG1C2_GBRAIN_BUILD.release, leftOut, judgeChecks: poisonedPerArm });
    expect(JSON.stringify(poisonedFinal)).not.toContain('CANARY_PRIVATE_ARM');
    expect(poisonedFinal.comparisons[0]!.descriptive).toContain('1 unknown arm key(s)');

    // panelMain items CLI supports --left-out matching verdict.ts and refuses invalid --left-out
    const outCli = join(dir, 'panel-leftout-out');
    await panelMain([
      'items', '--benchmark', 'bg1-dev', '--receipts', h1Dir,
      '--judge', 'openai:gpt-6.2-astra', '--total', '120',
      '--left-out', 'memory-bank=pilot failed: 0 stored memories', '--out', outCli,
    ], { questions: half1 });
    expect(readFileSync(join(outCli, ['prompts', 'local', 'jsonl'].join('.')), 'utf8').trim().split('\n')).toHaveLength(120);
    await expect(panelMain([
      'items', '--benchmark', 'bg1-dev', '--receipts', h1Dir,
      '--judge', 'openai:gpt-6.2-astra', '--total', '120',
      '--left-out', 'gbrain=invalid', '--out', join(dir, 'panel-bad-leftout'),
    ], { questions: half1 })).rejects.toThrow("gbrain's row can't be left out");

    // confirmPilot also reconciles --left-out with a 2-arm bg1-dev panel check
    const qsDev1 = makeQuestions(['bg1-dev-01'], 64);
    const devDataset = { revision: 'dev', files: [] };
    const pilot2Dir = join(dir, 'pilot-2arm');
    for (const c of m.smoke_cells.filter(x => x.system !== 'ext-memory-bank')) {
      writeUnit(pilot2Dir, c, qsDev1, devDataset);
    }
    const p2Fp = fingerprintReceiptDirs([pilot2Dir]);
    const twoArmPilotPanels = CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1-dev', p2Fp, activeArms));
    const validMint = {
      mode: 'real', status: 'pass', per_kept_world: 320, gemini_requests: 1600, kept: 5, limit: 504,
      slots: CONFIRM2_CONVERSATIONS.slice(0, 5).map(world => ({ world, kept: true, requests: 320 })),
    };
    const p2FailWithoutFlag = confirmPilot([pilot2Dir], {
      set: 'BG1-C2',
      brainCounts: { tagged_facts: 100, slotted_facts: 80, changing_slots: 20 },
      memoryCounts: { 'extract-first': 80 },
      mintRate: validMint,
      judgeChecks: twoArmPilotPanels,
    });
    expect(p2FailWithoutFlag.pass).toBe(false);
    const p2PassWithFlag = confirmPilot([pilot2Dir], {
      set: 'BG1-C2',
      leftOut,
      brainCounts: { tagged_facts: 100, slotted_facts: 80, changing_slots: 20 },
      memoryCounts: { 'extract-first': 80 },
      mintRate: validMint,
      judgeChecks: twoArmPilotPanels,
    });
    expect(p2PassWithFlag.pass).toBe(true);
    expect(p2PassWithFlag.rows.map(r => r.row)).toEqual(['gbrain', 'extract-first']);

    // Combined 3-arm pilot receipt dir (where memory-bank answered smoke before failing a pilot gate) cleanly draws
    // a 2-arm panel under --left-out while preserving the combined directory's source_fingerprint for confirmPilot
    const combinedPilotDir = join(dir, 'pilot-combined-3arm');
    for (const c of m.smoke_cells) writeUnit(combinedPilotDir, c, qsDev1, devDataset);
    const combinedDrawn = drawBg1Items({
      receiptDirs: [combinedPilotDir],
      judge: 'openai:gpt-6.2-astra',
      questions: qsDev1,
      total: 120,
      requiredArms: activeArms,
    });
    expect(Object.keys(combinedDrawn.by_arm).sort()).toEqual(['ext-extract-first', 'gbrain-defaults']);
    const combinedFp = fingerprintReceiptDirs([combinedPilotDir]);
    const combinedPanels = CONFIRM2_GATING_JUDGES.map(j => makePanelCheck(j, 'bg1-dev', combinedFp, activeArms));
    const combinedPilotRes = confirmPilot([combinedPilotDir], {
      set: 'BG1-C2',
      leftOut,
      brainCounts: { tagged_facts: 100, slotted_facts: 80, changing_slots: 20 },
      memoryCounts: { 'extract-first': 80 },
      mintRate: validMint,
      judgeChecks: combinedPanels,
    });
    expect(combinedPilotRes.pass).toBe(true);
  }, 20_000);
});

describe('GST-5849 #5: supply.ts fails closed on missing, unrecognized, conflicting, or mixed slot modes', () => {
  const slots5 = CONFIRM2_CONVERSATIONS.slice(0, 5);

  function prepLogs(out: string) {
    mkdirSync(join(out, 'proxy', 'requests'), { recursive: true });
    for (const wid of slots5) {
      writeFileSync(join(out, 'proxy', 'requests', `${wid}-gemini.jsonl`), '{"refused":false}\n'.repeat(100));
    }
  }

  test('refuses missing mode, unknown mode, conflicting val/render modes, mixed real/drill slots, and --fake with real records', () => {
    const dir = scratch('item5-supply');

    // Missing mode must fail closed (never default to real)
    const missingOut = join(dir, 'bg1-custody-missing-mode');
    mkdirSync(join(missingOut, 'render'), { recursive: true });
    prepLogs(missingOut);
    for (const wid of slots5) {
      writeFileSync(join(missingOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, status: 'pass' }));
    }
    expect(() => supplyCheck(['--bg1c2', '--out', missingOut])).toThrow('missing or unrecognized mode (missing)');
    expect(existsSync(join(missingOut, 'render', 'supply.json'))).toBe(false);

    // Unrecognized mode must fail closed
    const unknownOut = join(dir, 'bg1-custody-unknown-mode');
    mkdirSync(join(unknownOut, 'render'), { recursive: true });
    prepLogs(unknownOut);
    for (const wid of slots5) {
      writeFileSync(join(unknownOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, mode: 'synthetic', status: 'pass' }));
    }
    expect(() => supplyCheck(['--bg1c2', '--out', unknownOut])).toThrow('missing or unrecognized mode (synthetic)');

    // Conflicting validation vs render mode on the same slot must fail closed
    const conflictOut = join(dir, 'bg1-custody-conflict');
    mkdirSync(join(conflictOut, 'render'), { recursive: true });
    prepLogs(conflictOut);
    for (const wid of slots5) {
      writeFileSync(join(conflictOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, mode: 'real', status: 'pass' }));
      writeFileSync(join(conflictOut, 'render', `${wid}.json`), JSON.stringify({ world: wid, mode: wid === slots5[0] ? 'drill' : 'real', status: 'written' }));
    }
    expect(() => supplyCheck(['--bg1c2', '--out', conflictOut])).toThrow('conflicting modes');

    // Mixed real and drill slots must fail closed
    const mixedOut = join(dir, 'bg1-custody-mixed');
    mkdirSync(join(mixedOut, 'render'), { recursive: true });
    prepLogs(mixedOut);
    for (const [i, wid] of slots5.entries()) {
      writeFileSync(join(mixedOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, mode: i === 0 ? 'drill' : 'real', status: 'pass' }));
    }
    expect(() => supplyCheck(['--bg1c2', '--out', mixedOut])).toThrow('mix real and drill modes');

    // --fake passed against real-mode records must fail closed
    const realOut = join(dir, 'bg1-custody-real');
    mkdirSync(join(realOut, 'render'), { recursive: true });
    prepLogs(realOut);
    for (const wid of slots5) {
      writeFileSync(join(realOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, mode: 'real', status: 'pass' }));
    }
    expect(() => supplyCheck(['--bg1c2', '--fake', '--out', realOut])).toThrow('real-mode records while --fake was passed');

    // JSON null render record beside a passing real validation record must fail closed (not treated as absent)
    const nullRenderOut = join(dir, 'bg1-custody-null-render');
    mkdirSync(join(nullRenderOut, 'render'), { recursive: true });
    prepLogs(nullRenderOut);
    for (const wid of slots5) {
      writeFileSync(join(nullRenderOut, 'render', `${wid}.validation.json`), JSON.stringify({ world: wid, mode: 'real', status: 'pass' }));
    }
    writeFileSync(join(nullRenderOut, 'render', `${slots5[0]}.json`), 'null\n');
    expect(() => supplyCheck(['--bg1c2', '--out', nullRenderOut])).toThrow('must be a JSON object');

    // JSON null validation record beside a dropped render record must fail closed
    const nullValOut = join(dir, 'bg1-custody-null-val');
    mkdirSync(join(nullValOut, 'render'), { recursive: true });
    prepLogs(nullValOut);
    for (const wid of slots5) {
      writeFileSync(join(nullValOut, 'render', `${wid}.json`), JSON.stringify({ world: wid, mode: 'real', status: 'dropped' }));
    }
    writeFileSync(join(nullValOut, 'render', `${slots5[0]}.validation.json`), 'null\n');
    expect(() => supplyCheck(['--bg1c2', '--out', nullValOut])).toThrow('must be a JSON object');

    // Explicit real mode with logs succeeds and writes mode: real
    const ok = supplyCheck(['--bg1c2', '--out', realOut]);
    expect(ok.pass).toBe(true);
    expect(JSON.parse(readFileSync(join(realOut, 'render', 'supply.json'), 'utf8')).mode).toBe('real');
  });
});

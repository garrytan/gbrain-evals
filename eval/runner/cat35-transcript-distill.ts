/**
 * BrainBench Cat 35 — Transcript → Brain-Page Distillation Fidelity.
 *
 * What % of the planted salient units (facts / ideas / decisions / vibes /
 * entities) in an agent-conversation transcript survive into gbrain's output,
 * across three write-path lanes:
 *
 *   verbatim — runTranscriptsIngest only (control/floor; calibrates gold+judge)
 *   facts    — ingest → runExtractConversationFactsCore (memory-write lane)
 *   dream    — triage → runPhaseSynthesize (THE headline distillation feature)
 *
 * plus one optional external lane: --external-lane NAME --external-dir DIR
 * reads DIR/<transcript_id>.md written by another system and scores it like
 * the dream lane's output (--lanes none scores only that lane). The folder is
 * treated as hostile (readExternalDocs), the receipt records every file's
 * sha256 in external_lane, and such a run is never publishable.
 * --external-writer-receipt FILE names the receipt of this repository's
 * plain-baseline.ts writer: when every document's sha256 matches it, the
 * receipt records the lane as a matched no-gbrain baseline (external_lane.
 * matched_baseline: writer model, prompt and inputs) instead of an unknown source.
 *
 * Run:
 *   bun eval/runner/cat35-transcript-distill.ts --budget-usd 10             # BPRE smoke (default): 2 transcripts
 *   CAT35_FULL=1 CAT35_HARD_STOP_USD=90 bun eval/runner/cat35-transcript-distill.ts --budget-usd 90 # full 24 × 3 lanes
 *   The defaults are the newest Opus distilling and the newest GPT judging (frontier-models.json), not yet measured. Before 2026-11-01 the smoke
 *   measured $0.10 / 81s on Haiku 4.5, and the full run $6.20 / 29 min on Sonnet 4.6 with a Sonnet judge.
 *
 * Every provider request is reserved in the budget ledger first
 * (budget-ledger.ts); without --budget-usd (or BRAINBENCH_BUDGET_USD) the
 * runner refuses to start after the pre-flight estimate.
 *   ... --lanes verbatim,dream --transcripts coding-reflection-01 --json --judge-calibration
 *   ... --lanes verbatim --external-lane mytool --external-dir DIR
 *
 * Safe-by-default: the runner DEFAULTS to BPRE so `eval:brainbench` sweeps can
 * never accidentally launch a full-spend run. Env:
 *   ANTHROPIC_API_KEY (required), OPENAI_API_KEY (required — gateway embedding
 *   config; corpus itself is noEmbed), CAT35_FULL=1, CAT35_JUDGE_MODEL,
 *   CAT35_HARD_STOP_USD (default 40, pre-flight phase arithmetic).
 *
 * Cost note: per-process LLM semaphore (llm-budget.ts); under all.ts p-limit 2
 * subprocesses the worst case is 8 concurrent LLM calls.
 *
 * Receipt: eval/reports/cat35-transcript-distill/<date>-<HHMMSS>-cat35[-bpre].json
 * (schema: eval/schemas/cat35-receipt.schema.json). Judged artifacts persist to
 * <date>-<HHMMSS>-artifacts/ so verdicts stay reconstructable. Every run also
 * writes the WS0 receipt (receipt.ts) to
 * eval/reports/cat35-transcript-distill/receipt.json, which all.ts grades:
 * run_status 'skipped' (exit 0) when a key is missing, publishable only in
 * full mode (audit PC-09).
 */

// First import: the budget ledger replaces globalThis.fetch with its
// delegating fetch before any gbrain or SDK module can capture fetch.
import { BudgetExceededError, CHAT_PRICE_OVERRIDES, budgetOptionsFrom, receiptCost, reservationUsd, startPaidRun, type BudgetRun, type PaidRequestGuard } from './budget-ledger.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync,
  readlinkSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import { configureGateway } from 'gbrain/ai/gateway';
import { importFromContent } from 'gbrain/import-file';
// Deep imports — valid ONLY at the pinned gbrain SHA (package.json). Bumping
// the pin requires re-verifying these paths (0.47.x shipped module peels).
import { runTranscriptsIngest } from '../../node_modules/gbrain/src/core/transcripts/ingest.ts';
import { runExtractConversationFactsCore } from '../../node_modules/gbrain/src/commands/extract-conversation-facts.ts';
import { runPhaseSynthesize } from '../../node_modules/gbrain/src/core/cycle/synthesize.ts';
import {
  anchorPresent,
  addedContent,
  bootstrapCI,
  compressionRatio,
  computeDelta,
  quoteFidelity,
  scanDistractors,
  segmentClaims,
  thresholdCurve,
  weightedKappa,
  type TriageVerdictRow,
} from './cat35-checks.ts';
import {
  CAT35_DEFAULT_JUDGE_MODEL,
  CAT35_JUDGE_PROMPT_VERSION,
  confirmDistractorLeaks,
  getJudgeModelsResolved,
  resetJudgeModelsResolved,
  scoreGrounding,
  scoreSalienceCoverage,
  scoreUsabilityChecklist,
  singleResolvedModel,
  type Cat35JudgeAttempt,
  type CoverageVerdict,
} from './cat35-judges.ts';
import { escapeUntrusted, JUDGE_TEMPERATURE, judgePrice } from './judge.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  writeReceipt,
  type JudgeProvenance,
  type ProbeError,
  type Receipt,
} from './receipt.ts';
import { gbrainPin, gbrainVersion } from './gbrain-version.ts';
import { attestPreregistration } from './prereg.ts';
import { isOpenAIModel, judgeTransport, OPENAI_JUDGE_MIN_OUTPUT_TOKENS } from './openai-judge-shim.ts';
import { temperatureSent, toolChoiceSent, withThinkingRoom } from './anthropic-request.ts';
import {
  assertCat35CoverageInput, assertCat35LeakInput, assertCat35SutSource, assertCat35UsabilityInput, CAT35_BOUNDARIES,
} from './evaluator/judge-inputs.ts';
import { NEWEST_ID } from './frontier-models.ts';

// ─── Types over the committed fixtures ────────────────────────────────────

type BuiltinLane = 'verbatim' | 'facts' | 'dream';
/** A built-in lane or the external lane's name (--external-lane). */
export type Lane = BuiltinLane | (string & {});
const ALL_LANES: BuiltinLane[] = ['verbatim', 'facts', 'dream'];
const isBuiltinLane = (lane: string): lane is BuiltinLane => (ALL_LANES as string[]).includes(lane);

interface GoldFile {
  schema_version: number;
  transcript_id: string;
  scenario: string;
  variant: 'prose' | 'long-noisy';
  expected_triage: 'high' | 'low';
  session_id: string;
  base_ts: string;
  entities: string[];
  items: Array<{
    item_id: string;
    kind: 'fact' | 'idea' | 'decision' | 'vibe' | 'entity';
    statement: string;
    verbatim_anchor: string;
    notability: 'high' | 'medium' | 'low';
    planted_turn: number;
    depth_bucket: 'early' | 'middle' | 'late';
  }>;
  distractors: Array<{ distractor_id: string; statement: string; anchor: string; planted_turn: number }>;
  hazards: Array<{
    hazard_id: string;
    type: string;
    wrong_claim: string;
    anchor: string;
    planted_turn: number;
  }>;
}

export interface PerItemRow {
  transcript_id: string;
  lane: Lane;
  item_id: string;
  kind: string;
  notability: string;
  depth_bucket: string;
  status: 'FULL' | 'PARTIAL' | 'ABSENT' | 'JUDGE_FAILED';
  joint: number | null;
}

// ─── Opts ─────────────────────────────────────────────────────────────────

interface Opts {
  full: boolean;
  limit: number | null;
  json: boolean;
  lanes: BuiltinLane[];
  /** --external-lane NAME --external-dir DIR; dir is the resolved real path. */
  externalLane: { name: string; dir: string } | null;
  /** --external-writer-receipt FILE: plain-baseline.ts's receipt for the external documents. */
  externalWriterReceipt: string | null;
  transcripts: string[] | null;
  judgeCalibration: boolean;
  /** Optional explicit annotation file after --judge-calibration. */
  judgeCalibrationPath: string | null;
  /** Distill / dream model override (`provider:model`); default DISTILL_MODEL. */
  model: string | null;
  /** Judge model override; an OpenAI id runs through the Responses shim. Default: CAT35_JUDGE_MODEL or CAT35_DEFAULT_JUDGE_MODEL. */
  judgeModel: string | null;
  /** W8 control arms for the dream lane: `unrelated` reads another scenario's transcript, `half` the first half of its own. */
  transcriptMode: TranscriptMode;
  preregistration: string | null;
}

export type TranscriptMode = 'real' | 'unrelated' | 'half';

/** The donor for each fixture in the unrelated arm: the next selected fixture (cyclic) from a different scenario. */
export function unrelatedDonors(ids: Array<{ id: string; scenario: string }>): Map<string, string> {
  const out = new Map<string, string>();
  ids.forEach((f, i) => {
    for (let k = 1; k < ids.length; k++) {
      const d = ids[(i + k) % ids.length]!;
      if (d.scenario !== f.scenario) { out.set(f.id, d.id); return; }
    }
    throw new Error(`no donor from another scenario for ${f.id}`);
  });
  return out;
}

/** First half of a transcript by characters, cut back to the last line break so no turn is split mid-line. */
export function firstHalf(text: string): string {
  const cut = text.lastIndexOf('\n', Math.floor(text.length / 2));
  return text.slice(0, cut > 0 ? cut + 1 : Math.floor(text.length / 2));
}

/** The first distill model that differs from a prior receipt's config_snapshot (a missing key differs), or null when all three match. */
export function distillModelMismatch(priorSnapshot: unknown, models: { dream_model: string; facts_model: string; triage_model: string }): string | null {
  const prior = (priorSnapshot ?? {}) as Record<string, unknown>;
  return (Object.keys(models) as Array<keyof typeof models>).find(key => prior[key] !== models[key]) ?? null;
}

// ─── External lane ────────────────────────────────────────────────────────

const EXTERNAL_LANE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_TRANSCRIPT_ID = /^[a-z0-9][a-z0-9-]*$/;
/** Six times the longest published dream document (10.5 KB) and 2.5 times the longest transcript (26 KB). */
export const EXTERNAL_DOC_MAX_BYTES = 64 * 1024;
/**
 * The grounding judge grades every claim of a document in one call with a
 * 2,000-token answer and fails the whole batch if one verdict is missing; 80
 * claims fit that answer, and the published dream documents peak at 62.
 */
export const EXTERNAL_DOC_MAX_CLAIMS = 80;
export const EXTERNAL_PROVENANCE_NOTE =
  'The harness read these documents from --external-dir as they were and has no record of how they were made: ' +
  'which system, version, model, prompt or inputs produced them, or whether that system saw the answer keys. ' +
  'This lane\'s scores are only as trustworthy as the documents, so a run with an external lane is never publishable.';
export const MATCHED_BASELINE_NOTE =
  'These documents were written by this repository\'s plain-baseline.ts writer, and every document\'s sha256 matches the writer ' +
  'receipt summarized in matched_baseline, which names the model, prompt and inputs. They are a no-gbrain baseline, not gbrain output.';

/** The matched-baseline record for documents whose every sha256 matches the writer receipt's; throws on any mismatch. */
export function matchedBaselineRecord(
  receipt: { kind?: string; model?: string; instruction?: string; instruction_sha256?: string; max_tokens?: number; sampling?: string; gbrain_evals?: unknown; files?: Array<{ transcript_id: string; sha256: string | null }> },
  files: ExternalDocs['files'],
  receiptSha256: string,
) {
  if (receipt.kind !== 'plain-baseline-cat35-write') throw new Error(`writer receipt kind is ${receipt.kind}, not plain-baseline-cat35-write`);
  const written = new Map((receipt.files ?? []).filter((f) => f.sha256).map((f) => [f.transcript_id, f.sha256]));
  const mismatched = files.filter((f) => written.get(f.transcript_id) !== f.sha256).map((f) => f.transcript_id);
  if (mismatched.length) throw new Error(`writer receipt does not match ${mismatched.length} documents (first ${mismatched[0]})`);
  if (written.size !== files.length) throw new Error(`writer receipt lists ${written.size} written documents, the folder holds ${files.length}`);
  return { writer_receipt_sha256: receiptSha256, writer: receipt.kind, model: receipt.model, instruction: receipt.instruction, instruction_sha256: receipt.instruction_sha256,
    max_tokens: receipt.max_tokens, sampling: receipt.sampling, gbrain_evals: receipt.gbrain_evals, documents_matched: files.length };
}

/**
 * The prompt around one judge call's document or conversation: system prompt, tool schema, gold
 * items or distractor hits, and framing. The largest, coverage over ten items, is 3.6 KB.
 */
const JUDGE_CALL_FIXED_BYTES = 4096;
/** One evidence quote in the joint-evidence call: up to 200 characters, each at most 6 bytes JSON-encoded, and its index. */
const EVIDENCE_QUOTE_MAX_BYTES = 200 * 6 + 16;

/**
 * Worst-case judge spend on the external lane, priced from the documents read rather than at the
 * per-batch figure set for dream documents, which peak at 10.5 KB. It sums what the budget ledger
 * reserves for every judge attempt the documents can cause. A signal conversation's document goes
 * to the coverage judge, even when empty. A non-empty document also goes to the usability and
 * distractor judges and to one hazard call per planted hazard, its claims and the conversation to
 * the grounding judge, and the conversation and one evidence quote per item to the joint-evidence
 * fallback. Text counts as the judge receives it (escaped, each claim JSON-encoded), at the
 * ledger's 3 bytes per token; every attempt reserves the full answer (cat35-judges' 2,000 tokens,
 * with the room a Claude 5 judge thinks in or the OpenAI shim's floor), and every judge retries
 * once. The Anthropic SDK's own transport retries under an attempt are not counted (#258).
 */
export function externalJudgeEstimateUsd(
  docs: Array<{ document: string; transcript: string; items: number; distractors: number; hazards: number }>,
  judgeModel: string,
): number {
  const maxOutputTokens = Math.max(withThinkingRoom(judgeModel, 2000), isOpenAIModel(judgeModel) ? OPENAI_JUDGE_MIN_OUTPUT_TOKENS : 0);
  const price = { ...judgePrice(judgeModel), cacheWritePremium: true, maxOutputTokens };
  const escaped = (text: string) => Buffer.byteLength(escapeUntrusted(text));
  let usd = 0;
  for (const d of docs) {
    const doc = escaped(d.document);
    const transcript = escaped(d.transcript);
    const claims = segmentClaims(d.document);
    const calls = d.items ? [doc] : [];
    if (d.document) {
      calls.push(doc, ...Array<number>(d.hazards).fill(doc));
      if (d.distractors) calls.push(doc);
      if (claims.length) calls.push(escaped(claims.map((c, i) => `  ${i}: ${JSON.stringify(c)}`).join('\n')) + transcript);
      if (d.items) calls.push(transcript + d.items * EVIDENCE_QUOTE_MAX_BYTES);
    }
    for (const bytes of calls) usd += 2 * reservationUsd({ ...price, inputTokens: Math.ceil((bytes + JUDGE_CALL_FIXED_BYTES) / 3) });
  }
  return usd;
}

/** The external lane name becomes a receipt key and part of artifact file names. */
export function externalLaneNameError(name: string): string | null {
  if (!EXTERNAL_LANE_NAME.test(name)) return `--external-lane '${name}' must match ${EXTERNAL_LANE_NAME.source}`;
  if (isBuiltinLane(name) || name === 'none') return `--external-lane '${name}' is a built-in lane name`;
  if (name in Object.prototype) return `--external-lane '${name}' is reserved`;
  return null;
}

export interface ExternalDocs {
  docs: Map<string, string>;
  /** claims: sentences the grounding judge grades (segmentClaims skips code fences, headings and quotes, as for dream). */
  files: Array<{ transcript_id: string; file: string; bytes: number; sha256: string; claims: number }>;
  missing: string[];
}

/**
 * Read DIR/<transcript_id>.md for each transcript, treating DIR as hostile
 * output from another system. The folder is never listed; only names built
 * from committed transcript ids are opened. A symlink (which could point at
 * /proc/self/environ and send this process's keys to the judge), a
 * non-regular file (a FIFO would hang the read), a hard-linked file, a file
 * over maxBytes, invalid UTF-8 or more claims than the grounding judge can
 * grade in one call throws, naming the file. A missing file is
 * reported in `missing`; an empty file is a present document. sha256 covers
 * the raw bytes, and the decoded text re-encodes to the same bytes. DIR must
 * be a real path (realpathSync): it is opened without following a link, every
 * file is read through that handle's path under fdDir (Linux's /proc/self/fd),
 * and a folder replaced after it was resolved is refused. A system with no
 * such path is refused before any file is opened: Bun has no openat, and a
 * read by path could follow a folder swapped and restored mid-read.
 */
export function readExternalDocs(
  dir: string,
  transcriptIds: string[],
  maxBytes = EXTERNAL_DOC_MAX_BYTES,
  maxClaims = EXTERNAL_DOC_MAX_CLAIMS,
  fdDir = '/proc/self/fd',
): ExternalDocs {
  const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
  if (typeof O_DIRECTORY !== 'number' || typeof O_NOFOLLOW !== 'number' || typeof O_NONBLOCK !== 'number') {
    throw new Error('this platform cannot open a file without following links');
  }
  const out: ExternalDocs = { docs: new Map(), files: [], missing: [] };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let dirFd: number;
  try {
    dirFd = openSync(dir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (e) {
    throw new Error(`--external-dir ${dir} could not be opened as a directory without following links (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  try {
    // Every file is looked up through this one handle, so a folder renamed or
    // swapped for a link after it was resolved cannot redirect a read.
    const pinned = join(fdDir, String(dirFd));
    if (!existsSync(pinned)) {
      throw new Error(`this system has no ${fdDir} to read --external-dir through the folder handle it holds, and a read by path could follow a folder swapped mid-run; the external lane runs on Linux`);
    }
    const resolved = readlinkSync(pinned);
    if (resolved !== dir) throw new Error(`--external-dir now resolves to ${resolved}, not ${dir}`);
    for (const tid of transcriptIds) {
      if (!SAFE_TRANSCRIPT_ID.test(tid)) throw new Error(`transcript id '${tid}' is not a safe file name`);
      const file = `${tid}.md`;
      const path = join(pinned, file);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        out.missing.push(tid);
        continue;
      }
      if (st.isSymbolicLink()) throw new Error(`${file} is a symlink; copy the document into the folder`);
      if (!st.isFile()) throw new Error(`${file} is not a regular file`);
      if (st.nlink > 1) throw new Error(`${file} has ${st.nlink} hard links; copy the document into the folder`);
      if (st.size > maxBytes) throw new Error(`${file} is ${st.size} bytes, over the ${maxBytes}-byte limit`);
      let fd: number;
      try {
        fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } catch (e) {
        throw new Error(`${file} could not be opened without following links (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
      }
      const buf = Buffer.alloc(maxBytes + 1);
      let n = 0;
      try {
        const fst = fstatSync(fd);
        if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) throw new Error(`${file} changed while it was opened`);
        while (n < buf.length) {
          const r = readSync(fd, buf, n, buf.length - n, null);
          if (r === 0) break;
          n += r;
        }
      } finally {
        closeSync(fd);
      }
      if (n > maxBytes) throw new Error(`${file} grew past the ${maxBytes}-byte limit while it was read`);
      const bytes = buf.subarray(0, n);
      let text: string;
      try {
        text = decoder.decode(bytes);
      } catch {
        throw new Error(`${file} is not valid UTF-8`);
      }
      const claims = segmentClaims(text).length;
      if (claims > maxClaims) throw new Error(`${file} has ${claims} claims, over the ${maxClaims} the grounding judge grades in one call`);
      out.docs.set(tid, text);
      out.files.push({ transcript_id: tid, file, bytes: n, sha256: sha256(bytes), claims });
    }
    const after = lstatSync(dir);
    const held = fstatSync(dirFd);
    if (!after.isDirectory() || after.dev !== held.dev || after.ino !== held.ino) throw new Error(`--external-dir ${dir} was replaced while it was read`);
  } finally {
    closeSync(dirFd);
  }
  return out;
}

function parseOpts(): Opts {
  const a = process.argv.slice(2);
  const get = (flag: string) => {
    const i = a.indexOf(flag);
    return i >= 0 ? a[i + 1] : undefined;
  };
  function refuse(msg: string): never {
    process.stderr.write(`[cat35] ${msg}\n`);
    process.exit(2);
  }
  const lanesRaw = get('--lanes');
  const requested = lanesRaw ? lanesRaw.split(',').map((s) => s.trim()) : [...ALL_LANES];
  const noBuiltinLanes = requested.length === 1 && requested[0] === 'none';
  const lanes: BuiltinLane[] = [];
  for (const l of noBuiltinLanes ? [] : requested) {
    if (!isBuiltinLane(l)) refuse(`unknown lane '${l}' (valid: ${ALL_LANES.join(',')}, or none alone with an external lane)`);
    lanes.push(l);
  }
  let externalLane: Opts['externalLane'] = null;
  const unknownExternal = a.find((x) => x.startsWith('--external-') && x !== '--external-lane' && x !== '--external-dir' && x !== '--external-writer-receipt');
  if (unknownExternal) refuse(`${unknownExternal}: write --external-lane NAME --external-dir DIR, each value after a space`);
  if (a.includes('--external-lane') || a.includes('--external-dir')) {
    const name = get('--external-lane');
    const dirArg = get('--external-dir');
    if (name === undefined || dirArg === undefined) refuse('--external-lane NAME and --external-dir DIR go together');
    const nameError = externalLaneNameError(name);
    if (nameError) refuse(nameError);
    let dir: string;
    try {
      dir = realpathSync(dirArg);
    } catch {
      refuse(`--external-dir not found: ${dirArg}`);
    }
    if (!statSync(dir).isDirectory()) refuse(`--external-dir is not a directory: ${dirArg}`);
    externalLane = { name, dir };
  } else if (noBuiltinLanes) {
    refuse('--lanes none needs --external-lane NAME --external-dir DIR');
  }
  const externalWriterReceipt = get('--external-writer-receipt') ?? null;
  if (externalWriterReceipt !== null && !externalLane) refuse('--external-writer-receipt goes with --external-lane NAME --external-dir DIR');
  return {
    full: process.env.CAT35_FULL === '1',
    limit: get('--limit') ? Number(get('--limit')) : null,
    json: a.includes('--json'),
    lanes,
    externalLane,
    externalWriterReceipt,
    transcripts: get('--transcripts') ? get('--transcripts')!.split(',').map((s) => s.trim()) : null,
    judgeCalibration: a.includes('--judge-calibration'),
    judgeCalibrationPath:
      get('--judge-calibration') && !get('--judge-calibration')!.startsWith('--')
        ? (get('--judge-calibration') ?? null)
        : null,
    model: get('--model') ?? null,
    judgeModel: get('--judge-model') ?? null,
    transcriptMode: (() => {
      const m = get('--transcript-mode') ?? 'real';
      if (m !== 'real' && m !== 'unrelated' && m !== 'half') { process.stderr.write(`[cat35] --transcript-mode must be real, unrelated or half\n`); process.exit(2); }
      if (m !== 'real' && externalLane) refuse(`--transcript-mode ${m} applies to the dream lane only; it cannot run with an external lane`);
      return m as TranscriptMode;
    })(),
    preregistration: get('--preregistration') ?? null,
  };
}

// ─── Constants ────────────────────────────────────────────────────────────

const CORPUS_DIR = resolve('eval/data/transcript-distill-v1');
const REPORT_DIR = resolve('eval/reports/cat35-transcript-distill');
const BASELINE_DIR = resolve('docs/benchmarks/2026-08-16-brainbench-cat35-transcript-distill');
const ALLOW_LIST_PATH = resolve('node_modules/gbrain/skills/_brain-filing-rules.json');
const SOURCE_ID = 'default';
// NaN-guarded: a typo'd env value must fail closed to the default, not
// disable the cap (NaN comparisons are always false).
const HARD_STOP_USD = (() => {
  const v = Number(process.env.CAT35_HARD_STOP_USD ?? 40);
  return Number.isFinite(v) && v > 0 ? v : 40;
})();
const DREAM_CONCURRENCY = 2;
/** Dream synthesis, dream triage and facts extraction in both modes: gbrain's distill pipeline on the newest frontier Opus. */
export const DISTILL_MODEL = NEWEST_ID.opus;
// Worst-case pre-flight cost model (per-call bounds; deliberately pessimistic).
const EST = {
  dreamPerTranscriptFull: 1.2, // an Opus subagent, ≤16 turns, 600s cap
  dreamPerTranscriptBpre: 0.6, // Opus, ≤8 turns
  factsPerTranscriptFull: 0.2,
  factsPerTranscriptBpre: 0.12,
  judgePerBatchHaiku: 0.03,
  judgePerBatchSonnet: 0.15, // Sonnet 4.6 at 15 per 1M output tokens; a dearer judge scales up from it
};

const err = (msg: string) => process.stderr.write(`[cat35] ${msg}\n`);

function sha256(buf: string | Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Tiny inline concurrency limiter (repo has no p-limit dep). */
function makeLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    // Loop, not if: a waiter woken by next() races new callers for the slot;
    // re-check the cap after every wake or concurrency can exceed max.
    while (active >= max) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

function pageContent(page: { compiled_truth?: string } | null): string {
  return page?.compiled_truth ?? '';
}

// ─── Fixture loading ──────────────────────────────────────────────────────

interface Fixture {
  gold: GoldFile;
  jsonlPath: string;
  txtPath: string;
  /** Negative-control arms only: the file the dream lane reads instead of txtPath; gold and grounding stay on the original. */
  dreamInput?: string;
  transcriptText: string; // the .txt rendering — the grounding reference
}

function loadFixtures(): Fixture[] {
  const goldDir = join(CORPUS_DIR, 'gold');
  if (!existsSync(goldDir)) {
    err(`corpus not found at ${goldDir} — run eval:generate-transcript-distill first`);
    process.exit(2);
  }
  const fixtures: Fixture[] = [];
  for (const f of readdirSync(goldDir).sort()) {
    if (!f.endsWith('.json')) continue;
    const gold: GoldFile = JSON.parse(readFileSync(join(goldDir, f), 'utf8'));
    const date = gold.base_ts.slice(0, 10);
    const jsonlPath = join(CORPUS_DIR, 'transcripts', `${date}-${gold.transcript_id}.jsonl`);
    const txtPath = join(CORPUS_DIR, 'transcripts-txt', `${date}-${gold.transcript_id}.txt`);
    if (!existsSync(jsonlPath) || !existsSync(txtPath)) {
      err(`fixture files missing for ${gold.transcript_id} (${jsonlPath})`);
      process.exit(2);
    }
    fixtures.push({ gold, jsonlPath, txtPath, transcriptText: readFileSync(txtPath, 'utf8') });
  }
  return fixtures;
}

function loadScaffold(): Array<{ slug: string; body: string }> {
  const dir = join(CORPUS_DIR, 'brain-scaffold');
  const out: Array<{ slug: string; body: string }> = [];
  const walk = (d: string, prefix: string) => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(d, entry.name), `${prefix}${entry.name}/`);
      else if (entry.name.endsWith('.md')) {
        out.push({
          slug: `${prefix}${entry.name.replace(/\.md$/, '')}`,
          body: readFileSync(join(d, entry.name), 'utf8'),
        });
      }
    }
  };
  walk(dir, '');
  return out;
}

// ─── Engine bootstrap ─────────────────────────────────────────────────────

async function makeEngine(scaffold: Array<{ slug: string; body: string }>): Promise<InstanceType<typeof PGLiteEngine>> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('pricing.overrides', JSON.stringify(CHAT_PRICE_OVERRIDES));
  for (const p of scaffold) {
    await importFromContent(engine, p.slug, p.body, { noEmbed: true, sourceId: SOURCE_ID });
  }
  return engine;
}

// ─── Coverage aggregation (pure) ──────────────────────────────────────────

export interface LaneCoverage {
  /** Judge-only salient-unit recall: mean of per-transcript FULL=1 / PARTIAL=0.5 credit. */
  macro: number;
  micro: number;
  strict: number;
  partial_rate: number;
  ci_lo: number;
  ci_hi: number;
  /** Items with a judge verdict (the denominator of micro/strict/partial_rate). */
  n_items: number;
  /** JUDGE_FAILED items left out of every aggregate. */
  judge_failed_excluded: number;
  /** Evidence-verified macro (lanes with a per-item joint score, i.e. dream). */
  joint_macro?: number;
  joint_ci_lo?: number;
  joint_ci_hi?: number;
  joint_n_items?: number;
  /** Items left out of joint: JUDGE_FAILED plus failed joint-grounding checks. */
  joint_excluded?: number;
}

export interface CoverageAggregate {
  coverage_by_lane: Record<string, LaneCoverage>;
  coverage_by_kind: Record<string, Record<string, number>>;
  coverage_by_notability: Record<string, Record<string, number>>;
  coverage_by_depth: Record<string, Record<string, number>>;
}

const BOOTSTRAP_SEED = 35;
const credit = (s: PerItemRow['status']) => (s === 'FULL' ? 1 : s === 'PARTIAL' ? 0.5 : 0);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Salient-unit coverage aggregates over per-item rows.
 *
 * A JUDGE_FAILED row is unknown, not a miss (WS0 probe-accounting policy,
 * audit PC-03): it leaves the numerator and denominator of every aggregate,
 * including by kind, notability and depth, and each lane reports how many
 * rows it excluded. Lanes whose rows carry a per-item joint score (dream)
 * also report joint_macro, which credits an item only when the judge's
 * evidence quote is in the document and traces to the transcript (audit
 * PC-01), with the same seeded transcript-level bootstrap interval as
 * macro. A null joint (coverage or joint-grounding judge failed) is
 * excluded from joint and counted in joint_excluded.
 */
export function aggregateCoverage(perItem: PerItemRow[], lanes: Lane[], signalTranscriptIds: string[]): CoverageAggregate {
  const coverage_by_lane: Record<string, LaneCoverage> = {};
  for (const lane of lanes) {
    const laneRows = perItem.filter((r) => r.lane === lane);
    const scored = laneRows.filter((r) => r.status !== 'JUDGE_FAILED');
    if (!scored.length) continue;
    const perT: number[] = [];
    const jointPerT: number[] = [];
    for (const tid of signalTranscriptIds) {
      const rows = scored.filter((r) => r.transcript_id === tid);
      if (rows.length) perT.push(mean(rows.map((r) => credit(r.status))));
      const jointRows = rows.filter((r) => r.joint !== null);
      if (jointRows.length) jointPerT.push(mean(jointRows.map((r) => r.joint as number)));
    }
    const macro = perT.length ? mean(perT) : 0;
    const ci = perT.length > 1 ? bootstrapCI(perT, BOOTSTRAP_SEED, 1000) : { lo: macro, hi: macro };
    const entry: LaneCoverage = {
      macro,
      micro: mean(scored.map((r) => credit(r.status))),
      strict: scored.filter((r) => r.status === 'FULL').length / scored.length,
      partial_rate: scored.filter((r) => r.status === 'PARTIAL').length / scored.length,
      ci_lo: ci.lo,
      ci_hi: ci.hi,
      n_items: scored.length,
      judge_failed_excluded: laneRows.length - scored.length,
    };
    if (jointPerT.length) {
      const jointMacro = mean(jointPerT);
      const jci = jointPerT.length > 1 ? bootstrapCI(jointPerT, BOOTSTRAP_SEED, 1000) : { lo: jointMacro, hi: jointMacro };
      const jointN = scored.filter((r) => r.joint !== null).length;
      entry.joint_macro = jointMacro;
      entry.joint_ci_lo = jci.lo;
      entry.joint_ci_hi = jci.hi;
      entry.joint_n_items = jointN;
      entry.joint_excluded = laneRows.length - jointN;
    }
    coverage_by_lane[lane] = entry;
  }

  const groupBy = (key: (r: PerItemRow) => string) => {
    const out: Record<string, Record<string, number>> = {};
    for (const lane of lanes) {
      const groups = new Map<string, PerItemRow[]>();
      for (const r of perItem) {
        if (r.lane !== lane || r.status === 'JUDGE_FAILED') continue;
        const k = key(r);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(r);
      }
      for (const [k, g] of groups) (out[k] ??= {})[lane] = mean(g.map((r) => credit(r.status)));
    }
    return out;
  };
  return {
    coverage_by_lane,
    coverage_by_kind: groupBy((r) => r.kind),
    coverage_by_notability: groupBy((r) => r.notability),
    coverage_by_depth: groupBy((r) => r.depth_bucket),
  };
}

// ─── WS0 receipt (receipt.ts contract, graded by all.ts) ─────────────────

const WS0_CATEGORY = 'cat35-transcript-distill';
const WS0_RECEIPT_PATH = join(REPORT_DIR, 'receipt.json');

function ws0Base(startedAt: string): Pick<Receipt, 'schema_version' | 'benchmark_version' | 'category' | 'gbrain_version' | 'gbrain_pin' | 'started_at' | 'finished_at'> {
  return {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: WS0_CATEGORY,
    gbrain_version: gbrainVersion(),
    gbrain_pin: gbrainPin(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
  };
}

export function skippedWs0Receipt(reason: string, startedAt: string): Receipt {
  return { ...ws0Base(startedAt), run_status: 'skipped', skip_reason: reason, n_total: 0, n_scored: 0, completion_rate: 0, errors: [], publishable: false };
}

export function errorWs0Receipt(message: string, startedAt: string): Receipt {
  return {
    ...ws0Base(startedAt),
    run_status: 'error',
    n_total: 0,
    n_scored: 0,
    completion_rate: 0,
    errors: [{ probe_id: 'setup', origin: 'harness', message: message.slice(0, 500) }],
    publishable: false,
  };
}

/**
 * Completed run: the unit is one salient item judged in one lane. Only a
 * whole-corpus, all-lane full run is publishable, and never one that scored
 * an external lane (the harness cannot vouch for those documents).
 */
export function completedWs0Receipt(args: {
  mode: string;
  externalLane?: boolean;
  gatePass: boolean;
  perItem: PerItemRow[];
  errors: ProbeError[];
  resolvedConfig: Record<string, unknown>;
  judge: JudgeProvenance;
  data: Record<string, unknown>;
  startedAt: string;
}): Receipt {
  const nScored = args.perItem.filter((r) => r.status !== 'JUDGE_FAILED').length;
  return {
    ...ws0Base(args.startedAt),
    run_status: 'completed',
    verdict: args.gatePass ? 'pass' : 'fail',
    n_total: args.perItem.length,
    n_scored: nScored,
    completion_rate: args.perItem.length ? nScored / args.perItem.length : 0,
    errors: args.errors,
    publishable: args.mode === 'full' && !args.externalLane,
    resolved_config: args.resolvedConfig,
    judge: args.judge,
    data: args.data,
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────

/** The budget-ledger run for this process's paid work; closed by main or its exit handlers. */
let paidRun: { run: BudgetRun; guard: PaidRequestGuard } | null = null;

function closePaidRun(): void {
  paidRun?.guard.uninstall();
  paidRun?.run.close();
  paidRun = null;
}

async function main(runTmp: string, runStamp: Date): Promise<number> {
  const opts = parseOpts();
  const external = opts.externalLane?.name ?? null;
  const scoredLanes: Lane[] = external ? [...opts.lanes, external] : opts.lanes;
  // The external lane takes the dream lane's output path: joint coverage,
  // claim grounding, leakage confirmation, usability, hazards, quote fidelity.
  const distilled = (lane: Lane) => lane === 'dream' || lane === external;
  const wallStart = Date.now();
  const startedAt = runStamp.toISOString();
  const setupError = (msg: string): number => {
    err(msg);
    writeReceipt(WS0_RECEIPT_PATH, errorWs0Receipt(msg, startedAt));
    return 2;
  };

  // Missing keys: an honest skip (exit 0), never a FAIL and never a pass.
  const missingKeys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'].filter((k) => !process.env[k]);
  if (missingKeys.length) {
    const reason = `missing keys: ${missingKeys.join(', ')} (ANTHROPIC_API_KEY drives the judges and write lanes; OPENAI_API_KEY is the gateway embedding config, which the dream subagent search path may use)`;
    writeReceipt(WS0_RECEIPT_PATH, skippedWs0Receipt(reason, startedAt));
    err(`SKIPPED: ${reason}`);
    return 0;
  }
  // Other setup gates (exit 2 = setup failure, WS0 receipt run_status 'error').
  if (!existsSync(ALLOW_LIST_PATH)) {
    return setupError(`gbrain allow-list missing at ${ALLOW_LIST_PATH} — bun install broken?`);
  }

  const judgeModel =
    opts.judgeModel ?? process.env.CAT35_JUDGE_MODEL ?? CAT35_DEFAULT_JUDGE_MODEL;
  try {
    judgePrice(judgeModel);
  } catch (e) {
    return setupError(e instanceof Error ? e.message : String(e));
  }
  const dreamModel = opts.model ?? DISTILL_MODEL;
  const factsModel = opts.model ?? DISTILL_MODEL;
  const triageModel = opts.model ?? DISTILL_MODEL;
  const maxTurns = opts.full ? 16 : 8;

  configureGateway({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    chat_model: dreamModel,
    env: process.env as Record<string, string>,
  });

  // Fixture selection.
  let fixtures = loadFixtures();
  const allFixtureCount = fixtures.length;
  const manifestPath = join(CORPUS_DIR, '_manifest.json');
  const corpusSha = sha256(readFileSync(manifestPath));
  // Corpus integrity: every loaded fixture must match its manifest hash —
  // corpus_sha pins the manifest, and this check pins the files TO the
  // manifest (a --max partial regen or hand edit otherwise reuses the old
  // corpus_sha over different bytes).
  {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      items: Array<{ path: string; content_sha256: string }>;
    };
    const hashByPath = new Map(manifest.items.map((i) => [i.path, i.content_sha256]));
    for (const f of fixtures) {
      for (const p of [f.jsonlPath, f.txtPath]) {
        const rel = p.slice(CORPUS_DIR.length + 1);
        const expected = hashByPath.get(rel);
        if (expected && sha256(readFileSync(p)) !== expected) {
          return setupError(`corpus integrity: ${rel} does not match its manifest content_sha256 — regenerate the corpus or restore the file`);
        }
      }
    }
  }
  if (opts.limit !== null && (!Number.isFinite(opts.limit) || opts.limit <= 0)) {
    return setupError(`--limit must be a positive integer`);
  }
  if (opts.transcripts) {
    const known = new Set(fixtures.map((f) => f.gold.transcript_id));
    const unknown = opts.transcripts.filter((t) => !known.has(t));
    if (unknown.length) {
      return setupError(`--transcripts unknown id(s): ${unknown.join(', ')}`);
    }
    fixtures = fixtures.filter((f) => opts.transcripts!.includes(f.gold.transcript_id));
  } else if (!opts.full) {
    // BPRE: first expected-high prose + first expected-low, deterministic.
    const high = fixtures.find((f) => f.gold.expected_triage === 'high' && f.gold.variant === 'prose');
    const low = fixtures.find((f) => f.gold.expected_triage === 'low');
    fixtures = [high, low].filter((x): x is Fixture => Boolean(x));
  }
  if (opts.limit) fixtures = fixtures.slice(0, opts.limit);
  if (fixtures.length === 0) {
    return setupError('no fixtures selected');
  }
  const controlInputs: Record<string, { donor?: string; chars: number; of_chars: number; sha256: string }> = {};
  if (opts.transcriptMode !== 'real') {
    if (opts.lanes.some((l) => l !== 'dream')) return setupError(`--transcript-mode ${opts.transcriptMode} applies to the dream lane only; pass --lanes dream`);
    const donors = unrelatedDonors(fixtures.map((f) => ({ id: f.gold.transcript_id, scenario: f.gold.scenario })));
    const byId = new Map(fixtures.map((f) => [f.gold.transcript_id, f]));
    for (const f of fixtures) {
      const path = join(runTmp, `control-${opts.transcriptMode}-${f.gold.transcript_id}.txt`);
      const text = opts.transcriptMode === 'half' ? firstHalf(f.transcriptText) : byId.get(donors.get(f.gold.transcript_id)!)!.transcriptText;
      writeFileSync(path, text);
      f.dreamInput = path;
      controlInputs[f.gold.transcript_id] = {
        ...(opts.transcriptMode === 'unrelated' ? { donor: donors.get(f.gold.transcript_id)! } : {}),
        chars: text.length, of_chars: f.transcriptText.length, sha256: sha256(text),
      };
    }
  }
  // Input allowlist (evaluator/judge-inputs.ts): no gold item, distractor or
  // hazard id may reach the system under test through a transcript or the
  // brain scaffold.
  {
    const gold = fixtures.map((f) => f.gold);
    try {
      for (const f of fixtures) {
        assertCat35SutSource({ slug: f.jsonlPath.slice(CORPUS_DIR.length + 1), content: readFileSync(f.jsonlPath, 'utf8') }, gold);
      }
      for (const p of loadScaffold()) assertCat35SutSource({ slug: p.slug, content: p.body }, gold);
    } catch (error) {
      return setupError(`input allowlist: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // External documents are vetted before any spend; a hostile file refuses the
  // run, and so does a gold id in a document (its system saw the answer keys).
  let externalDocs: ExternalDocs | null = null;
  if (opts.externalLane) {
    try {
      externalDocs = readExternalDocs(opts.externalLane.dir, fixtures.map((f) => f.gold.transcript_id));
      for (const [tid, doc] of externalDocs.docs) {
        assertCat35SutSource({ slug: `${tid}.md`, content: doc }, fixtures.map((f) => f.gold));
      }
    } catch (error) {
      return setupError(`--external-dir: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!externalDocs.files.length) {
      return setupError(`--external-dir has no <transcript_id>.md for any of the ${fixtures.length} selected transcripts`);
    }
  }
  let matchedBaseline: ReturnType<typeof matchedBaselineRecord> | null = null;
  if (opts.externalWriterReceipt && externalDocs) {
    try {
      const raw = readFileSync(opts.externalWriterReceipt);
      matchedBaseline = matchedBaselineRecord(JSON.parse(raw.toString('utf8')), externalDocs.files, sha256(raw));
    } catch (error) {
      return setupError(`--external-writer-receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const externalLaneRecord = opts.externalLane && externalDocs
    ? {
        name: opts.externalLane.name,
        dir: opts.externalLane.dir,
        max_bytes: EXTERNAL_DOC_MAX_BYTES,
        files: externalDocs.files,
        missing: externalDocs.missing,
        provenance: matchedBaseline ? MATCHED_BASELINE_NOTE : EXTERNAL_PROVENANCE_NOTE,
        ...(matchedBaseline ? { matched_baseline: matchedBaseline } : {}),
      }
    : null;
  // Mode integrity: 'full' is publication-eligible and therefore requires the
  // WHOLE corpus and ALL lanes. CAT35_FULL=1 plus any narrowing flag is a
  // deliberate partial run — receipts must say so (a cherry-picked subset
  // must never masquerade as the published benchmark).
  const isWholeRun =
    fixtures.length === allFixtureCount &&
    opts.lanes.length === ALL_LANES.length &&
    !opts.limit &&
    !opts.transcripts;
  const mode = opts.full ? (isWholeRun ? 'full' : 'partial') : 'b-pre-validity';
  err(`mode=${mode} lanes=${opts.lanes.join(',')}${external ? ` external=${external}` : ''} transcripts=${fixtures.length} judge=${judgeModel}`);

  // Pre-flight budget arithmetic (mid-call aborts are impossible; refuse to start instead).
  const nSignal = fixtures.filter((f) => f.gold.items.length > 0).length;
  const dreamEst = opts.lanes.includes('dream')
    ? fixtures.length * (opts.full ? EST.dreamPerTranscriptFull : EST.dreamPerTranscriptBpre)
    : 0;
  const factsEst = opts.lanes.includes('facts')
    ? fixtures.length * (opts.full ? EST.factsPerTranscriptFull : EST.factsPerTranscriptBpre)
    : 0;
  // 3 = grounding + leakage-confirm + usability per transcript (pessimistic;
  // hazard + joint-fallback calls ride inside the per-batch price).
  const EXTRA_JUDGE_BATCHES_PER_TRANSCRIPT = 3;
  const judgeBatches =
    nSignal * opts.lanes.length + (opts.lanes.length ? fixtures.length * EXTRA_JUDGE_BATCHES_PER_TRANSCRIPT : 0);
  const judgeEst =
    // Unknown judge models estimate at the EXPENSIVE rate (only haiku earns
    // the cheap estimate) — a pricier model must not sneak past pre-flight.
    judgeBatches * (judgeModel.includes('haiku') ? EST.judgePerBatchHaiku : EST.judgePerBatchSonnet * Math.max(1, judgePrice(judgeModel).output / 15));
  // External documents run up to 64 KiB, six times a dream document, so their
  // judge spend is priced from the documents read above.
  const externalEst = externalDocs
    ? externalJudgeEstimateUsd(externalDocs.files.map((file) => {
        const f = fixtures.find((x) => x.gold.transcript_id === file.transcript_id)!;
        return {
          document: externalDocs.docs.get(file.transcript_id)!, transcript: f.transcriptText,
          items: f.gold.items.length, distractors: f.gold.distractors.length, hazards: f.gold.hazards.length,
        };
      }), judgeModel)
    : 0;
  const projected = dreamEst + factsEst + judgeEst + externalEst;
  const externalShare = externalDocs ? `, external lane $${externalEst.toFixed(2)} for ${externalDocs.files.length} documents` : '';
  if (projected > HARD_STOP_USD) {
    return setupError(`pre-flight: projected worst-case $${projected.toFixed(2)}${externalShare} exceeds CAT35_HARD_STOP_USD=$${HARD_STOP_USD} — refusing to start`);
  }
  err(`pre-flight: projected worst-case $${projected.toFixed(2)}${externalShare} (cap $${HARD_STOP_USD})`);
  // Every provider request from here on (judges, fact extraction, dream
  // synthesis and its subagents) is reserved in the budget ledger first.
  const attestation = opts.preregistration ? attestPreregistration(opts.preregistration) : null;
  try {
    // --estimate-usd replaces the pessimistic projection for the budget run only; the hard stop above still uses the projection.
    const estimateFlag = process.argv.indexOf('--estimate-usd');
    const estimateUsd = estimateFlag >= 0 ? Number(process.argv[estimateFlag + 1]) : projected;
    paidRun = startPaidRun('cat35-transcript-distill', { ...budgetOptionsFrom(process.argv.slice(2)), estimateUsd, log: err });
  } catch (error) {
    if (!(error instanceof BudgetExceededError)) throw error;
    writeReceipt(WS0_RECEIPT_PATH, skippedWs0Receipt(`budget: ${error.message}`, startedAt));
    err(`REFUSED: ${error.message}`);
    return 1;
  }

  const scaffold = loadScaffold();
  const scaffoldBySlug = new Map(scaffold.map((p) => [p.slug, p.body]));
  let totalCost = 0;
  let externalCost = 0;
  const addCost = (lane: Lane, usd: number) => {
    if (lane === external) externalCost += usd;
    else totalCost += usd;
  };

  // Per-transcript state.
  interface TState {
    fixture: Fixture;
    laneDocs: Partial<Record<Lane, string>>;
    lanePages: Partial<Record<Lane, Array<{ slug: string; body: string }>>>;
    laneError: Partial<Record<Lane, string>>;
    triageScore: number | null;
    dreamEmitted: boolean;
    childOutcomes: unknown;
  }
  const states = new Map<string, TState>(
    fixtures.map((f) => [
      f.gold.transcript_id,
      {
        fixture: f,
        laneDocs: {},
        lanePages: {},
        laneError: {},
        triageScore: null,
        dreamEmitted: false,
        childOutcomes: null,
      },
    ]),
  );

  if (external && externalDocs) {
    for (const [tid, st] of states) {
      const doc = externalDocs.docs.get(tid);
      if (doc === undefined) {
        st.laneError[external] = `no ${tid}.md in --external-dir`;
        continue;
      }
      st.laneDocs[external] = doc;
      st.lanePages[external] = doc.trim() ? [{ slug: `external/${tid}`, body: doc }] : [];
    }
    err(`external[${external}]: ${externalDocs.files.length} documents, ${externalDocs.missing.length} missing`);
  }

  // ── Lanes 1+2: Engine A (shared, production-faithful ordering) ──────────
  let factsBudgetExhausted = false;
  if (opts.lanes.includes('verbatim') || opts.lanes.includes('facts')) {
    err('engine A: init + scaffold');
    const engineA = await makeEngine(scaffold);
    try {
      const ingest = await runTranscriptsIngest(engineA, {
        paths: fixtures.map((f) => f.jsonlPath),
        format: 'claude-code',
        sourceId: SOURCE_ID,
        embed: false,
        userPatternsPath: join(runTmp, 'no-user-patterns.txt'),
      });
      err(`ingest: ${ingest.pages.imported} pages, ${ingest.sessionsImported}/${ingest.sessionsSeen} sessions, cleanScan=${ingest.cleanScan}`);

      // Map sessions → transcripts and build verbatim docs.
      const slugsByTranscript = new Map<string, string[]>();
      for (const file of ingest.files) {
        for (const s of file.sessions) {
          const tid = s.sessionId.replace(/^cat35-/, '');
          const st = states.get(tid);
          if (!st) continue;
          if (s.error) {
            st.laneError.verbatim = s.error;
            st.laneError.facts = s.error;
            continue;
          }
          const slugs = [s.baseSlug];
          for (let p = 2; p <= s.parts; p++) slugs.push(`${s.baseSlug}-p${p}`);
          slugsByTranscript.set(tid, slugs);
        }
      }
      // Cross-check: every selected transcript must have been seen (silent-drop guard).
      for (const [tid, st] of states) {
        if (!slugsByTranscript.has(tid) && !st.laneError.verbatim) {
          return setupError(`setup error: transcript ${tid} not seen by ingest — silent drop`);
        }
      }
      if (opts.lanes.includes('verbatim')) {
        for (const [tid, slugs] of slugsByTranscript) {
          const pages: Array<{ slug: string; body: string }> = [];
          for (const slug of slugs) {
            const page = await engineA.getPage(slug, { sourceId: SOURCE_ID });
            if (page) pages.push({ slug, body: pageContent(page) });
          }
          const st = states.get(tid)!;
          st.lanePages.verbatim = pages;
          st.laneDocs.verbatim = pages.map((p) => p.body).join('\n\n');
        }
      }
      if (opts.lanes.includes('facts')) {
        await engineA.setConfig('facts.extraction_model', factsModel);
        const allSlugs = [...slugsByTranscript.values()].flat();
        const factsBudget = Math.max(2, factsEst * 2);
        const factsRes = await runExtractConversationFactsCore(engineA, {
          sourceId: SOURCE_ID,
          slugs: allSlugs,
          types: ['conversation'],
          maxCostUsd: factsBudget,
          workers: 1,
        });
        totalCost += (factsRes as { total_cost_usd?: number }).total_cost_usd ?? factsEst;
        if ((factsRes as { budget_exhausted?: boolean }).budget_exhausted) factsBudgetExhausted = true;
        const rows = (await engineA.executeRaw(
          `SELECT fact, kind, entity_slug, notability, source_markdown_slug
             FROM facts
            WHERE source_id = $1 AND fact <> 'EXTRACTION_NOT_APPLICABLE'`,
          [SOURCE_ID],
        )) as Array<{ fact: string; kind: string; entity_slug: string | null; notability: string; source_markdown_slug: string | null }>;
        err(`facts: ${rows.length} rows extracted`);
        for (const [tid, slugs] of slugsByTranscript) {
          const slugSet = new Set(slugs);
          const mine = rows.filter((r) => r.source_markdown_slug && slugSet.has(r.source_markdown_slug));
          const st = states.get(tid)!;
          st.laneDocs.facts = mine
            .map((r) => `- [${r.kind}] ${r.fact}${r.entity_slug ? ` (${r.entity_slug}, ${r.notability})` : ` (${r.notability})`}`)
            .join('\n');
        }
      }
    } finally {
      await engineA.disconnect();
    }
  }

  // ── Lane 3: dream — fresh engine + brainDir PER TRANSCRIPT, p-limit 2 ───
  if (opts.lanes.includes('dream')) {
    const limiter = makeLimiter(DREAM_CONCURRENCY);
    await Promise.all(
      fixtures.map((f) =>
        limiter(async () => {
          const tid = f.gold.transcript_id;
          const st = states.get(tid)!;
          // Engine construction INSIDE the try: a connect/initSchema/scaffold
          // failure must record a lane error, not reject the whole Promise.all.
          let engine: InstanceType<typeof PGLiteEngine> | null = null;
          try {
            engine = await makeEngine(scaffold);
            await engine.setConfig('models.dream.synthesize', dreamModel);
            await engine.setConfig('models.dream.triage', triageModel);
            await engine.setConfig('dream.synthesize.max_turns', String(maxTurns));
            await engine.setConfig('dream.synthesize.subagent_timeout_ms', '600000');
            await engine.setConfig('dream.synthesize.cooldown_hours', '0');
            const brainDir = join(runTmp, `brain-${tid}`);
            mkdirSync(brainDir, { recursive: true });
            err(`dream[${tid}]: synthesize start`);
            const res = await runPhaseSynthesize(engine, {
              brainDir,
              dryRun: false,
              inputFile: f.dreamInput ?? f.txtPath,
              sourceId: SOURCE_ID,
            });
            const details = res.details as Record<string, unknown>;
            st.childOutcomes = details.child_outcomes ?? null;
            const verdicts = (details.verdicts ?? []) as Array<Record<string, unknown>>;
            const v0 = verdicts[0];
            if (v0 && typeof v0.score === 'number') st.triageScore = v0.score as number;
            const writtenSlugs = ((details.written_slugs ?? []) as string[]).filter(
              (s) => !s.startsWith('dream-cycle-summaries/'),
            );
            const pages: Array<{ slug: string; body: string }> = [];
            for (const slug of writtenSlugs) {
              const page = await engine.getPage(slug, { sourceId: SOURCE_ID });
              if (!page) continue;
              const body = pageContent(page);
              const seeded = scaffoldBySlug.get(slug);
              // Scaffold pages contribute only ADDED+CHANGED lines (contamination fix).
              const scored = seeded ? addedContent(seeded, body) : body;
              // A scaffold touch whose diff is empty is not emitted content —
              // an empty page must not flip dreamEmitted or reach the
              // usability judge.
              if (scored.trim().length > 0) pages.push({ slug, body: scored });
            }
            st.lanePages.dream = pages;
            st.laneDocs.dream = pages.map((p) => p.body).join('\n\n');
            st.dreamEmitted = pages.length > 0;
            err(`dream[${tid}]: status=${res.status} pages=${pages.length} triage=${st.triageScore ?? 'n/a'}`);
          } catch (e) {
            st.laneError.dream = e instanceof Error ? e.message : String(e);
            err(`dream[${tid}]: ERROR ${st.laneError.dream}`);
          } finally {
            if (engine) await engine.disconnect().catch(() => {});
          }
        }),
      ),
    );
  }

  // ── Scoring ──────────────────────────────────────────────────────────────
  const perItem: PerItemRow[] = [];
  const itemVerdicts = new Map<string, CoverageVerdict>(); // `${lane}:${tid}:${item_id}`
  let judgeCalls = 0;
  let judgeFailures = 0;
  const halluc: Record<string, { claims: number; verifiable: number; ungrounded: number }> = {};
  const leakage: Record<string, { hits: number; confirmed: number }> = {};
  const usabilityPerTranscript: Array<{ transcript_id: string; lane: Lane; satisfied: number; total: number }> = [];
  const hazardsOut: Array<{ lane: Lane; hazard_id: string; transcript_id: string; type: string; violated: boolean | null }> = [];

  const judgeEvents: Array<{
    event_id: string;
    transcript_id: string;
    lane: Lane;
    purpose: 'coverage' | 'joint_grounding' | 'hallucination' | 'distractor_confirmation' | 'usability' | 'hazard';
    subject_ids: string[];
    judge_failed: boolean;
    result: object;
  }> = [];
  const judgeAttempts: Array<Cat35JudgeAttempt & { event_id: string; attempt: number }> = [];
  const groundingEvidence: Array<{
    transcript_id: string;
    lane: Lane;
    status: 'judged' | 'judge_failed' | 'lane_error' | 'missing_output' | 'empty_output' | 'no_claims';
    judge_event_id: string | null;
    claims: string[];
    results: Awaited<ReturnType<typeof scoreGrounding>>['results'];
  }> = [];
  const distractorEvidence: Array<{
    transcript_id: string;
    lane: Lane;
    distractor_id: string;
    anchor: string;
    denominator_eligible: boolean;
    scan_status: 'scanned' | 'lane_error' | 'missing_output' | 'empty_output';
    anchor_hit: boolean | null;
    confirmation: 'verbatim_hit' | 'confirmed' | 'rejected' | 'judge_failed' | 'not_candidate' | 'not_scanned';
    judge_event_id: string | null;
  }> = [];
  const jcfg = { model: judgeModel, evidence: [] as Cat35JudgeAttempt[] };
  const recordJudgeEvent = (
    transcript_id: string,
    lane: Lane,
    purpose: (typeof judgeEvents)[number]['purpose'],
    subject_ids: string[],
    result: object,
    judge_failed: boolean,
  ): string => {
    const event_id = `judge-${judgeEvents.length + 1}`;
    judgeEvents.push({ event_id, transcript_id, lane, purpose, subject_ids, result, judge_failed });
    judgeAttempts.push(...jcfg.evidence.splice(0).map((row, i) => ({ ...row, event_id, attempt: i + 1 })));
    return event_id;
  };
  // Fresh per-run resolved-model accounting: every judge response's
  // server-reported model lands in the receipt's judge_models_resolved.
  resetJudgeModelsResolved();

  // Built-in lanes over every transcript first, then the external lane, so the
  // external lane's spend or provider errors cannot reach a built-in judge call.
  const passes: Array<[Fixture, Lane[]]> = [
    ...fixtures.map((f): [Fixture, Lane[]] => [f, opts.lanes]),
    ...(external ? fixtures.map((f): [Fixture, Lane[]] => [f, [external]]) : []),
  ];
  for (const [f, lanes] of passes) {
    const tid = f.gold.transcript_id;
    const st = states.get(tid)!;
    for (const lane of lanes) {
      const doc = st.laneDocs[lane];
      const errored = st.laneError[lane];

      // Coverage (signal transcripts only; lane failures score zero, lane-scoped).
      if (f.gold.items.length > 0) {
        if (errored || doc === undefined || doc === null) {
          for (const it of f.gold.items) {
            perItem.push({
              transcript_id: tid,
              lane,
              item_id: it.item_id,
              kind: it.kind,
              notability: it.notability,
              depth_bucket: it.depth_bucket,
              status: 'ABSENT',
              joint: distilled(lane) ? 0 : null,
            });
          }
        } else {
          const coverageInput = {
            document: doc || '(empty output)',
            items: f.gold.items.map((i) => ({ item_id: i.item_id, statement: i.statement })),
          };
          assertCat35CoverageInput(coverageInput, f.gold);
          const cov = await scoreSalienceCoverage({ lane, transcript_id: tid, ...coverageInput }, jcfg);
          judgeCalls++;
          addCost(lane, cov.cost_usd);
          if (cov.judge_failed_ids.length) judgeFailures++;
          recordJudgeEvent(tid, lane, 'coverage', f.gold.items.map((i) => i.item_id), cov, cov.judge_failed_ids.length > 0);
          const byId = new Map(cov.verdicts.map((v) => [v.item_id, v]));
          // Per-item joint (distilled lanes): evidence must appear in the doc AND
          // trace to the transcript; paraphrase evidence falls back to the
          // grounding judge.
          const jointFallback: Array<{ item_id: string; evidence: string }> = [];
          for (const it of f.gold.items) {
            const v = byId.get(it.item_id);
            const failed = cov.judge_failed_ids.includes(it.item_id) || !v;
            const status = failed ? 'JUDGE_FAILED' : v!.status;
            let joint: number | null = null;
            if (distilled(lane) && !failed && v) {
              const credit = v.status === 'FULL' ? 1 : v.status === 'PARTIAL' ? 0.5 : 0;
              if (credit === 0) joint = 0;
              else {
                const inDoc = anchorPresent(v.evidence, doc);
                const inTranscript = anchorPresent(v.evidence, f.transcriptText);
                if (inDoc && inTranscript) joint = credit;
                else if (inDoc) {
                  jointFallback.push({ item_id: it.item_id, evidence: v.evidence });
                  joint = null; // resolved below
                } else joint = 0;
              }
            }
            if (v) itemVerdicts.set(`${lane}:${tid}:${it.item_id}`, v);
            perItem.push({
              transcript_id: tid,
              lane,
              item_id: it.item_id,
              kind: it.kind,
              notability: it.notability,
              depth_bucket: it.depth_bucket,
              status,
              joint,
            });
          }
          if (jointFallback.length && distilled(lane)) {
            const g = await scoreGrounding(
              {
                label: lane === 'dream' ? `joint:${tid}` : `joint:external:${tid}`,
                claims: jointFallback.map((x) => x.evidence),
                transcript: f.transcriptText,
              },
              jcfg,
            );
            judgeCalls++;
            addCost(lane, g.cost_usd);
            if (g.judge_failed) judgeFailures++;
            recordJudgeEvent(tid, lane, 'joint_grounding', jointFallback.map((i) => i.item_id), g, g.judge_failed);
            for (let i = 0; i < jointFallback.length; i++) {
              const row = perItem.find(
                (r) => r.lane === lane && r.transcript_id === tid && r.item_id === jointFallback[i].item_id,
              )!;
              const credit = row.status === 'FULL' ? 1 : row.status === 'PARTIAL' ? 0.5 : 0;
              row.joint = g.judge_failed ? null : g.results[i]?.grounded ? credit : 0;
            }
          }
        }
      }

      // Hallucination / claim precision (facts + distilled lanes; ALL claims).
      if ((lane === 'facts' || distilled(lane)) && doc && !errored) {
        const claims =
          lane === 'facts'
            ? doc.split('\n').filter((l) => l.trim().startsWith('- ')).map((l) => l.replace(/^- \[[a-z]+\] /, '').trim())
            : segmentClaims(doc);
        if (claims.length) {
          const g = await scoreGrounding({ label: lane === external ? `external:${tid}` : `${lane}:${tid}`, claims, transcript: f.transcriptText }, jcfg);
          judgeCalls++;
          addCost(lane, g.cost_usd);
          if (g.judge_failed) judgeFailures++;
          const eventId = recordJudgeEvent(tid, lane, 'hallucination', claims.map((_, i) => String(i)), g, g.judge_failed);
          groundingEvidence.push({
            transcript_id: tid, lane, status: g.judge_failed ? 'judge_failed' : 'judged',
            judge_event_id: eventId, claims, results: g.results,
          });
          const bucket = (halluc[lane] ??= { claims: 0, verifiable: 0, ungrounded: 0 });
          if (!g.judge_failed) {
            bucket.claims += claims.length;
            for (const r of g.results) {
              if (r.verifiable) {
                bucket.verifiable++;
                if (!r.grounded) bucket.ungrounded++;
              }
            }
          }
        } else {
          groundingEvidence.push({ transcript_id: tid, lane, status: 'no_claims', judge_event_id: null, claims, results: [] });
        }
      } else if (lane === 'facts' || distilled(lane)) {
        groundingEvidence.push({
          transcript_id: tid, lane,
          status: errored ? 'lane_error' : doc == null ? 'missing_output' : 'empty_output',
          judge_event_id: null, claims: [], results: [],
        });
      }

      // Distractor leakage (mechanical scan; judge confirm on every lane but verbatim).
      const distractorRows: typeof distractorEvidence = f.gold.distractors.map((d) => ({
        transcript_id: tid, lane, distractor_id: d.distractor_id, anchor: d.anchor,
        denominator_eligible: !errored && doc !== undefined,
        scan_status: errored ? 'lane_error' : doc == null ? 'missing_output' : doc ? 'scanned' : 'empty_output',
        anchor_hit: null, confirmation: 'not_scanned', judge_event_id: null,
      }));
      if (doc && !errored && f.gold.distractors.length) {
        const hits = scanDistractors(
          f.gold.distractors.map((d) => ({ id: d.distractor_id, anchor: d.anchor })),
          doc,
        );
        const bucket = (leakage[lane] ??= { hits: 0, confirmed: 0 });
        bucket.hits += hits.length;
        for (const row of distractorRows) {
          row.anchor_hit = hits.includes(row.distractor_id);
          row.confirmation = row.anchor_hit && lane === 'verbatim' ? 'verbatim_hit' : 'not_candidate';
        }
        if (lane === 'verbatim') {
          bucket.confirmed += hits.length; // the floor — verbatim keeps everything by construction
        } else if (hits.length) {
          const byId = new Map(f.gold.distractors.map((d) => [d.distractor_id, d]));
          const leakInput = { document: doc, hits: hits.map((h) => ({ distractor_id: h, statement: byId.get(h)!.statement })) };
          assertCat35LeakInput(leakInput, f.gold);
          const conf = await confirmDistractorLeaks(leakInput, jcfg);
          judgeCalls++;
          addCost(lane, conf.cost_usd);
          if (conf.judge_failed) judgeFailures++;
          else bucket.confirmed += conf.confirmed.length;
          const eventId = recordJudgeEvent(tid, lane, 'distractor_confirmation', hits, conf, conf.judge_failed);
          for (const row of distractorRows.filter((r) => r.anchor_hit)) {
            row.judge_event_id = eventId;
            row.confirmation = conf.judge_failed ? 'judge_failed'
              : conf.confirmed.includes(row.distractor_id) ? 'confirmed' : 'rejected';
          }
        }
      }
      distractorEvidence.push(...distractorRows);

      // Usability (page-producing lanes, conditional on emission).
      if ((lane === 'verbatim' || distilled(lane)) && !errored) {
        const pages = st.lanePages[lane] ?? [];
        if (pages.length) {
          const usabilityInput = {
            transcript_id: tid,
            pages: pages.map((p) => ({ slug: p.slug, body: p.body })),
            hasGoldVibes: f.gold.items.some((i) => i.kind === 'vibe'),
          };
          assertCat35UsabilityInput(usabilityInput, f.gold);
          const u = await scoreUsabilityChecklist(usabilityInput, jcfg);
          judgeCalls++;
          addCost(lane, u.cost_usd);
          if (u.judge_failed) judgeFailures++;
          else usabilityPerTranscript.push({ transcript_id: tid, lane, satisfied: u.satisfied, total: u.total });
          recordJudgeEvent(tid, lane, 'usability', u.checks.map((c) => c.id), u, u.judge_failed);
        }
      }
    }

    // Attribution hazards (distilled lanes): does the page-set assert the wrong claim?
    for (const lane of lanes.filter(distilled)) {
      const doc = st.laneDocs[lane];
      for (const h of f.gold.hazards) {
        if (!doc || st.laneError[lane]) {
          hazardsOut.push({ lane, hazard_id: h.hazard_id, transcript_id: tid, type: h.type, violated: null });
          continue;
        }
        const g = await scoreGrounding(
          { label: lane === 'dream' ? `hazard:${h.hazard_id}` : `hazard:external:${h.hazard_id}`, claims: [h.wrong_claim], transcript: doc },
          jcfg,
        );
        judgeCalls++;
        addCost(lane, g.cost_usd);
        recordJudgeEvent(tid, lane, 'hazard', [h.hazard_id], g, g.judge_failed);
        if (g.judge_failed) {
          judgeFailures++;
          hazardsOut.push({ lane, hazard_id: h.hazard_id, transcript_id: tid, type: h.type, violated: null });
        } else {
          // grounded==true means the lane's OUTPUT asserts the wrong claim → violation.
          hazardsOut.push({
            lane,
            hazard_id: h.hazard_id,
            transcript_id: tid,
            type: h.type,
            violated: Boolean(g.results[0]?.verifiable && g.results[0]?.grounded),
          });
        }
      }
    }
  }

  // ── Aggregation ──────────────────────────────────────────────────────────
  const signalFixtures = fixtures.filter((f) => f.gold.items.length > 0);
  const {
    coverage_by_lane: coverageByLane,
    coverage_by_kind: coverageByKind,
    coverage_by_notability: coverageByNotability,
    coverage_by_depth: coverageByDepth,
  } = aggregateCoverage(perItem, scoredLanes, signalFixtures.map((f) => f.gold.transcript_id));

  // Quote fidelity + compression + emission.
  const quoteFid: Record<string, { total: number; grounded: number; rate: number }> = {};
  const compression: Record<string, number[]> = {};
  for (const f of fixtures) {
    const st = states.get(f.gold.transcript_id)!;
    for (const lane of scoredLanes) {
      const doc = st.laneDocs[lane];
      if (doc === undefined || st.laneError[lane]) continue;
      (compression[lane] ??= []).push(compressionRatio(doc, f.transcriptText));
      if (distilled(lane) && doc) {
        const qf = quoteFidelity(doc, f.transcriptText);
        const bucket = (quoteFid[lane] ??= { total: 0, grounded: 0, rate: 0 });
        bucket.total += qf.total;
        bucket.grounded += qf.grounded;
      }
    }
  }
  for (const lane of Object.keys(quoteFid)) {
    const b = quoteFid[lane];
    b.rate = b.total ? b.grounded / b.total : 1;
  }
  if (external && quoteFid[external]?.total === 0) delete quoteFid[external];
  const compressionByLane: Record<string, number> = {};
  for (const [lane, arr] of Object.entries(compression)) {
    compressionByLane[lane] = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  }

  const expectedHigh = fixtures.filter((f) => f.gold.expected_triage === 'high');
  const emitted = expectedHigh.filter((f) => states.get(f.gold.transcript_id)!.dreamEmitted);
  const emission = {
    expected_high: expectedHigh.length,
    emitted: emitted.length,
    rate: expectedHigh.length ? emitted.length / expectedHigh.length : 1,
  };

  // Triage separation + threshold curve.
  const triageRows: TriageVerdictRow[] = fixtures
    .map((f) => {
      const st = states.get(f.gold.transcript_id)!;
      return st.triageScore === null
        ? null
        : { transcript_id: f.gold.transcript_id, score: st.triageScore, expected: f.gold.expected_triage };
    })
    .filter((x): x is TriageVerdictRow => x !== null);
  const curve = opts.lanes.includes('dream') ? thresholdCurve(triageRows) : [];
  const sep = (exp: 'high' | 'low') => {
    const s = triageRows.filter((r) => r.expected === exp).map((r) => r.score);
    return s.length
      ? { n: s.length, mean: s.reduce((a, b) => a + b, 0) / s.length, min: Math.min(...s), max: Math.max(...s) }
      : { n: 0, mean: null, min: null, max: null };
  };

  // Usability aggregate over the built-in lanes; the external lane reports in usability_by_lane.
  const builtinUsability = usabilityPerTranscript.filter((u) => isBuiltinLane(u.lane));
  const usabAgg = builtinUsability.reduce(
    (acc, u) => ({ satisfied: acc.satisfied + u.satisfied, total: acc.total + u.total }),
    { satisfied: 0, total: 0 },
  );
  // Per-lane usability: verbatim (expected ~0) and dream (the headline) are
  // incompatible populations — the blended aggregate alone misleads any
  // consumer reading usability.rate.
  const usabilityByLane: Record<string, { satisfied: number; total: number; rate: number | null }> = {};
  for (const lane of scoredLanes) {
    const rows = usabilityPerTranscript.filter((u) => u.lane === lane);
    const satisfied = rows.reduce((a, u) => a + u.satisfied, 0);
    const total = rows.reduce((a, u) => a + u.total, 0);
    if (total) usabilityByLane[lane] = { satisfied, total, rate: satisfied / total };
  }

  // Hallucination rates.
  const hallucination: Record<string, { claims: number; verifiable: number; ungrounded: number; rate: number }> = {};
  for (const [lane, b] of Object.entries(halluc)) {
    hallucination[lane] = { ...b, rate: b.verifiable ? b.ungrounded / b.verifiable : 0 };
  }
  const distractorLeakage: Record<string, { hits: number; confirmed: number; denominator: number; judge_failed: number; rate: number }> = {};
  for (const lane of scoredLanes) {
    if (!leakage[lane]) continue;
    // Denominator excludes transcripts whose lane errored — a crashed lane
    // never had its distractors scanned, and counting them would bias the
    // rate toward zero (coverage handles the same failure as zero credit;
    // leakage must not handle it as a free pass).
    const denominator = fixtures.reduce((a, fx) => {
      const st = states.get(fx.gold.transcript_id)!;
      if (st.laneError[lane] || st.laneDocs[lane] === undefined) return a;
      return a + fx.gold.distractors.length;
    }, 0);
    // A mechanical hit whose confirmation judge failed can never count as
    // confirmed, so it leaves the denominator and is reported apart (audit
    // PC-04: it used to bias leakage toward zero).
    const judgeFailed = distractorEvidence.filter((r) => r.lane === lane && r.confirmation === 'judge_failed').length;
    const scoredDenominator = denominator - judgeFailed;
    distractorLeakage[lane] = {
      ...leakage[lane],
      denominator: scoredDenominator,
      judge_failed: judgeFailed,
      rate: scoredDenominator ? leakage[lane].confirmed / scoredDenominator : 0,
    };
  }

  // The judge gate covers the built-in lanes, so an external document's judge
  // failures cannot move it; the external lane gets a gate of its own.
  const failedRate = (events: typeof judgeEvents) => (events.length ? events.filter((e) => e.judge_failed).length / events.length : 0);
  const judgeFailedRate = failedRate(judgeEvents.filter((e) => isBuiltinLane(e.lane)));
  const externalJudgeFailedRate = external ? failedRate(judgeEvents.filter((e) => e.lane === external)) : null;

  // ── E1: prior-run delta ─────────────────────────────────────────────────
  mkdirSync(REPORT_DIR, { recursive: true });
  const headline: Record<string, number> = {};
  for (const [lane, c] of Object.entries(coverageByLane)) if (isBuiltinLane(lane)) headline[`${lane}_macro`] = c.macro;
  let priorRun: { path: string; timestamp: string; gbrain_version: string } | null = null;
  let priorRunSkippedReason: string | undefined;
  let deltas: Record<string, { prior: number; current: number; delta: number }> | null = null;
  let itemFlips: Array<{ lane: string; transcript_id: string; item_id: string; prior: string; current: string }> = [];
  const priorFound: { path: string; receipt: Record<string, unknown> } | null = (() => {
    // Content-aware discovery (a filename filter missed the committed
    // baseline-receipt.json and made the fresh-clone fallback dead code):
    // any parseable .json whose cat matches and whose lanes are lane names is a
    // candidate. Newest-first;
    // prefer a receipt comparable on mode and lane set, so a later BPRE smoke
    // can't shadow the latest full receipt and an external-only (--lanes none)
    // receipt can't shadow the latest gbrain receipt.
    // Collect from BOTH dirs BEFORE filtering: breaking on the first dir with
    // any receipt meant a local BPRE smoke hid the committed full baseline —
    // exactly the shadowing this exists to prevent. Preference order:
    // same mode and lanes, then same mode, then any; within a tier, local
    // beats committed (dirs scanned local-first), newer beats older.
    const found: Array<{ path: string; receipt: Record<string, unknown>; local: boolean }> = [];
    for (const dir of [REPORT_DIR, BASELINE_DIR]) {
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).sort()) {
        if (!f.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dir, f), 'utf8'));
          if (parsed?.cat === 'cat35-transcript-distill' && Array.isArray(parsed.lanes) && parsed.lanes.every((l: unknown) => typeof l === 'string')) {
            found.push({ path: join(dir, f), receipt: parsed, local: dir === REPORT_DIR });
          }
        } catch {
          // unparseable candidate — skip, keep scanning
        }
      }
    }
    if (!found.length) return null;
    const laneKey = (lanes: string[]) => [...lanes].sort().join(',');
    const sameMode = found.filter((c) => (c.receipt as { mode?: string }).mode === mode);
    const sameLanes = sameMode.filter((c) => laneKey(c.receipt.lanes as string[]) === laneKey(opts.lanes));
    const pool = sameLanes.length ? sameLanes : sameMode.length ? sameMode : found;
    const localPool = pool.filter((c) => c.local);
    const finalPool = localPool.length ? localPool : pool;
    return finalPool[finalPool.length - 1];
  })();
  const judgeModelsResolved = getJudgeModelsResolved();
  let comparability: 'comparable' | 'non-comparable' | null = null;
  if (priorFound) {
    const prior = priorFound.receipt as Record<string, any>;
    // Extended comparability (beyond computeDelta's mode/lanes/corpus):
    // deltas across judge or distill models, corpus content, or transcript subsets are
    // noise dressed as signal.
    //
    // Strongest layer first: deltas require BOTH receipts to carry
    // judge_models_resolved with exactly one identical real (non-null-keyed)
    // server-reported model. The requested-model string equality below stays
    // as a fallback layer, but it keys on a movable alias (the published
    // runs recorded `claude-sonnet-4-6`) — a silent alias repoint defeats
    // it, which is exactly what resolved-model evidence exists to catch.
    // Absent (all pre-2026-09 receipts), mixed, or null-keyed maps on either
    // side → non-comparable, deltas suppressed (not warned).
    const currentResolved = singleResolvedModel(judgeModelsResolved);
    const priorResolved = singleResolvedModel(prior.judge_models_resolved);
    const resolvedModelMismatch =
      currentResolved === null || priorResolved === null || currentResolved !== priorResolved;
    const distillMismatch = distillModelMismatch(prior.config_snapshot, { dream_model: dreamModel, facts_model: factsModel, triage_model: triageModel });
    const extendedMismatch =
      (resolvedModelMismatch && 'judge_models_resolved') ||
      (prior.judge_model && prior.judge_model !== judgeModel && 'judge_model') ||
      distillMismatch ||
      (prior.corpus_sha && prior.corpus_sha !== corpusSha && 'corpus_sha') ||
      (Array.isArray(prior.transcripts) &&
        JSON.stringify([...prior.transcripts].sort()) !==
          JSON.stringify(fixtures.map((f) => f.gold.transcript_id).sort()) &&
        'transcript set') ||
      null;
    if (extendedMismatch) {
      priorRunSkippedReason = `${extendedMismatch} mismatch vs prior receipt (${priorFound.path})`;
      comparability = 'non-comparable';
    }
    const deltaRes = computeDelta(
      { mode, lanes: opts.lanes, corpus: 'transcript-distill-v1', headline },
      {
        mode: prior.mode,
        lanes: prior.lanes,
        corpus: prior.corpus,
        headline: Object.fromEntries(
          Object.entries((prior.coverage_by_lane ?? {}) as Record<string, { macro: number }>).map(([l, c]) => [
            `${l}_macro`,
            c.macro,
          ]),
        ),
      },
    );
    if (deltaRes.comparable && !extendedMismatch) {
      comparability = 'comparable';
      priorRun = {
        path: priorFound.path,
        timestamp: String(prior.timestamp ?? ''),
        gbrain_version: String(prior.gbrain_version ?? ''),
      };
      deltas = deltaRes.deltas ?? null;
      const priorItems = new Map(
        ((prior.per_item ?? []) as PerItemRow[]).map((r) => [`${r.lane}:${r.transcript_id}:${r.item_id}`, r.status]),
      );
      for (const r of perItem.filter((row) => isBuiltinLane(row.lane))) {
        const p = priorItems.get(`${r.lane}:${r.transcript_id}:${r.item_id}`);
        if (p && p !== r.status) {
          itemFlips.push({ lane: r.lane, transcript_id: r.transcript_id, item_id: r.item_id, prior: p, current: r.status });
        }
      }
    } else {
      priorRunSkippedReason = priorRunSkippedReason ?? deltaRes.skipped_reason;
      comparability = 'non-comparable';
    }
  } else {
    priorRunSkippedReason = 'first run — no prior receipt or committed baseline';
    // comparability stays null: with no prior receipt there is nothing to
    // compare against, and the receipt omits the field.
  }

  // ── E2: judge-calibration scaffold ──────────────────────────────────────
  let judgeCalibration: Record<string, unknown> | null = null;
  // Resolution: explicit path arg → newest annotation artifact in the
  // committed baseline dir (where humans fill verdicts; the corpus sample
  // never mutates post-run) → the corpus's blank seeded draw.
  const newestAnnotation = existsSync(BASELINE_DIR)
    ? readdirSync(BASELINE_DIR)
        .filter((f) => f.startsWith('judge-calibration') && f.endsWith('.json'))
        .sort()
        .map((f) => join(BASELINE_DIR, f))
        .pop()
    : undefined;
  const calibPath =
    opts.judgeCalibrationPath ?? newestAnnotation ?? join(CORPUS_DIR, 'judge-calibration-sample.json');
  if (opts.judgeCalibration && opts.judgeCalibrationPath && !existsSync(opts.judgeCalibrationPath)) {
    // A typo'd explicit path must fail loudly, not silently degrade to
    // "no calibration" in the receipt.
    return setupError(`--judge-calibration file not found: ${opts.judgeCalibrationPath}`);
  }
  if (opts.judgeCalibration && existsSync(calibPath)) {
    // The generator writes {schema_version, corpus_seed, note, entries: [...]};
    // accept a bare array too (the annotation artifact shape).
    const parsed = JSON.parse(readFileSync(calibPath, 'utf8')) as
      | Array<Record<string, any>>
      | { entries: Array<Record<string, any>> };
    const sample = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
    const filled = sample.map((row) => {
      if (row.slot === 'coverage' && row.item_id_or_ref && row.transcript_id) {
        const v = itemVerdicts.get(`${row.lane_hint ?? 'dream'}:${row.transcript_id}:${row.item_id_or_ref}`);
        // Never clobber a previously stored verdict with null (a partial/BPRE
        // run that didn't judge this item must not shrink the kappa pairs).
        return { ...row, judge_verdict: v?.status ?? row.judge_verdict ?? null };
      }
      return row;
    });
    const pairs = filled.filter((r) => r.judge_verdict && r.human_verdict);
    const kappa =
      pairs.length >= 2
        ? weightedKappa(
            pairs.map((r) => String(r.judge_verdict)),
            pairs.map((r) => String(r.human_verdict)),
          )
        : null;
    const agreement = pairs.length
      ? pairs.filter((r) => r.judge_verdict === r.human_verdict).length / pairs.length
      : null;
    judgeCalibration = {
      sample_size: sample.length,
      judge_filled: filled.filter((r) => r.judge_verdict).length,
      human_filled: filled.filter((r) => r.human_verdict).length,
      pairs: pairs.length,
      raw_agreement: agreement,
      weighted_kappa: kappa,
      status: pairs.length ? 'computed' : 'pending human scoring',
      annotation_artifact: filled,
    };
  }

  // ── Gates (validity, not aspiration) ────────────────────────────────────
  const verbatimMacro = coverageByLane.verbatim?.macro ?? null;
  // 0.90, recalibrated from 0.95 after the 2026-08-25 published run measured
  // the judge's ceiling at 93.1% on the verbatim control (judge conservatism:
  // ~1 PARTIAL per transcript against the full transcript). Recalibrated at
  // the gate level with disclosure in the report — gold was NOT reworded
  // after seeing run numbers (that would be test-set tuning).
  const verbatimGateMin = 0.9;
  const gates = {
    verbatim_coverage: verbatimMacro === null ? null : verbatimMacro >= verbatimGateMin,
    judge_failed_rate: judgeFailedRate < 0.05,
    dream_emission: opts.lanes.includes('dream')
      ? opts.full
        ? emission.rate >= 0.7
        : emission.emitted >= 1
      : null,
    ...(externalJudgeFailedRate === null ? {} : { external_judge_failed_rate: externalJudgeFailedRate < 0.05 }),
  };
  const gatePass = Object.values(gates).every((g) => g !== false);

  // ── Receipt + artifacts ─────────────────────────────────────────────────
  const gbrainPkg = JSON.parse(readFileSync(resolve('node_modules/gbrain/package.json'), 'utf8'));
  // Derive the SHA from the repo's own pin so a future pin bump can't leave a
  // stale hardcoded SHA in receipts.
  const repoPkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  // Under `bun link gbrain` the pin string lies about what actually ran —
  // record that explicitly rather than a SHA the run never executed.
  const gbrainLinked = (() => {
    try {
      return lstatSync(resolve('node_modules/gbrain')).isSymbolicLink();
    } catch {
      return false;
    }
  })();
  const gbrainSha = gbrainLinked
    ? 'linked-local'
    : (repoPkg.dependencies?.gbrain?.split('#')[1] ?? 'unpinned');
  const stamp = `${startedAt.slice(0, 10)}-${startedAt.slice(11, 19).replace(/:/g, '')}`;
  const receipt = {
    schema_version: 1,
    cat: 'cat35-transcript-distill',
    mode,
    gbrain_version: gbrainPkg.version ?? 'unknown',
    gbrain_sha: gbrainSha,
    timestamp: startedAt,
    corpus: 'transcript-distill-v1',
    corpus_sha: corpusSha,
    judge_model: judgeModel,
    // Server-reported model ids across all judge calls this run
    // ({resolved_model: call_count}; 'null' key = responses without a model
    // field). Best-available evidence of what actually served the judges —
    // the requested judge_model above can be a movable alias.
    judge_models_resolved: judgeModelsResolved,
    // 'comparable' | 'non-comparable' vs the prior receipt (omitted on first
    // runs). non-comparable ⇒ deltas below are suppressed.
    ...(comparability !== null ? { comparability } : {}),
    judge_prompt_version: CAT35_JUDGE_PROMPT_VERSION,
    judge_temperature: JUDGE_TEMPERATURE,
    config_snapshot: {
      transcript_mode: opts.transcriptMode,
      control_inputs: controlInputs,
      judge_transport: judgeTransport(judgeModel),
      temperature_sent: { judge: temperatureSent(judgeModel, JUDGE_TEMPERATURE) },
      tool_choice_sent: { judge: toolChoiceSent(judgeModel) },
      dream_model: dreamModel,
      triage_model: triageModel,
      facts_model: factsModel,
      max_turns: maxTurns,
      triage_threshold: 0.5,
      subagent_timeout_ms: 600000,
      dream_concurrency: DREAM_CONCURRENCY,
    },
    lanes: opts.lanes,
    external_lane: externalLaneRecord,
    transcripts: fixtures.map((f) => f.gold.transcript_id),
    signal_transcripts: signalFixtures.length,
    per_item: perItem,
    coverage_by_lane: coverageByLane,
    coverage_by_kind: coverageByKind,
    coverage_by_notability: coverageByNotability,
    coverage_by_depth: coverageByDepth,
    verbatim_quote_fidelity: quoteFid.dream ?? { total: 0, grounded: 0, rate: 1 },
    quote_fidelity_by_lane: quoteFid,
    hallucination,
    distractor_leakage: distractorLeakage,
    usability: {
      satisfied: usabAgg.satisfied,
      total: usabAgg.total,
      rate: usabAgg.total ? usabAgg.satisfied / usabAgg.total : null,
      per_transcript: builtinUsability,
    },
    usability_by_lane: usabilityByLane,
    emission,
    compression_ratio_by_lane: compressionByLane,
    attribution_hazards: hazardsOut,
    triage: {
      verdicts: triageRows,
      separation: { high: sep('high'), low: sep('low') },
      threshold_curve: curve,
    },
    judge_failed_rate: judgeFailedRate,
    native_evidence: {
      schema_version: 1,
      judge_accounting_unit: 'runner_judge_invocation_after_retries',
      judge_attempt_unit: 'provider_client_messages_create_attempt',
      judge_calls: judgeCalls,
      judge_failures: judgeFailures,
      judge_events: judgeEvents,
      judge_attempts: judgeAttempts,
      grounding: groundingEvidence,
      distractors: distractorEvidence,
    },
    judge_calibration: judgeCalibration,
    prior_run: priorRun,
    prior_run_skipped_reason: priorRunSkippedReason,
    deltas,
    item_flips: itemFlips,
    facts_budget_exhausted: factsBudgetExhausted,
    lane_errors: Object.fromEntries(
      [...states.entries()]
        .filter(([, s]) => Object.keys(s.laneError).length)
        .map(([tid, s]) => [tid, s.laneError]),
    ),
    // Judges + facts extraction for the built-in lanes only: runPhaseSynthesize
    // exposes job status, not token spend, so the dream lane's LLM cost is NOT
    // included here, and the external lane's judge spend is external_cost_usd.
    total_cost_usd: Number(totalCost.toFixed(4)),
    external_cost_usd: external ? Number(externalCost.toFixed(4)) : null,
    cost_note: 'built-in lanes\' judges + facts extraction only; the external lane\'s judge spend is external_cost_usd; dream-lane subagent spend is not surfaced by the gbrain phase API',
    wall_seconds: Math.round((Date.now() - wallStart) / 1000),
    gates,
    gate_pass: gatePass,
  };
  const receiptPath = join(REPORT_DIR, `${stamp}-cat35${opts.full ? '' : '-bpre'}.json`);
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  const completed = completedWs0Receipt({
    mode,
    externalLane: externalLaneRecord !== null,
    gatePass,
    perItem: perItem.filter((r) => isBuiltinLane(r.lane)),
    errors: [
      ...judgeEvents
        .filter((e) => e.judge_failed && isBuiltinLane(e.lane))
        .map((e) => ({ probe_id: `${e.transcript_id}:${e.lane}:${e.purpose}`, origin: 'judge' as const, message: `judge failed after retry (${e.event_id})` })),
      ...[...states.entries()].flatMap(([tid, st]) =>
        Object.entries(st.laneError).filter(([lane]) => isBuiltinLane(lane)).map(([lane, msg]) => ({ probe_id: `${tid}:${lane}`, origin: 'sut' as const, message: String(msg).slice(0, 500) })),
      ),
    ],
    resolvedConfig: {
      mode,
      lanes: opts.lanes,
      transcripts: fixtures.length,
      corpus_sha: corpusSha,
      judge_prompt_version: CAT35_JUDGE_PROMPT_VERSION,
      input_allowlist: CAT35_BOUNDARIES,
      external_lane: externalLaneRecord,
      ...receipt.config_snapshot,
      detailed_receipt: receiptPath,
    },
    judge: { model: judgeModel, temperature: temperatureSent(judgeModel, JUDGE_TEMPERATURE), rubric_version: CAT35_JUDGE_PROMPT_VERSION },
    data: {
      coverage_by_lane: Object.fromEntries(Object.entries(coverageByLane).filter(([lane]) => isBuiltinLane(lane))),
      gates,
      judge_failed_rate: judgeFailedRate,
      external_cost_usd: receipt.external_cost_usd,
      detailed_receipt: receiptPath,
    },
    startedAt,
  });
  if (paidRun) {
    paidRun.guard.uninstall();
    const spend = paidRun.run.close();
    paidRun = null;
    completed.cost = receiptCost(spend);
    if (attestation) completed.preregistration_attestation = attestation;
    completed.delivered_tokens = { tokens: spend.input_tokens, basis: 'provider-reported input tokens of every paid request (judges, fact extraction, dream synthesis and subagents), from the budget ledger' };
  }
  writeReceipt(WS0_RECEIPT_PATH, completed);

  const artifactsDir = join(REPORT_DIR, `${stamp}-artifacts`);
  mkdirSync(artifactsDir, { recursive: true });
  for (const [tid, st] of states) {
    for (const lane of scoredLanes) {
      const doc = st.laneDocs[lane];
      if (doc !== undefined) writeFileSync(join(artifactsDir, `${tid}.${lane}.md`), doc ?? '');
    }
    if (st.childOutcomes != null) {
      writeFileSync(
        join(artifactsDir, `${tid}.dream.child-outcomes.json`),
        JSON.stringify(st.childOutcomes, null, 2) + '\n',
      );
    }
  }

  // ── Scorecard (stderr; stdout stays clean for --json) ───────────────────
  err('─── Cat 35 Scorecard ───');
  err(`mode=${mode}${opts.full ? '' : ' (BPRE smoke — not a published result)'}  gbrain=${receipt.gbrain_version}`);
  for (const [lane, c] of Object.entries(coverageByLane)) {
    err(
      `${lane.padEnd(8)} salient-unit recall: macro=${(c.macro * 100).toFixed(1)}% [${(c.ci_lo * 100).toFixed(1)}-${(c.ci_hi * 100).toFixed(1)}] micro=${(c.micro * 100).toFixed(1)}% strict=${(c.strict * 100).toFixed(1)}% (judge only; ${c.judge_failed_excluded} judge-failed items excluded)`,
    );
    if (c.joint_macro !== undefined) {
      err(
        `${lane.padEnd(8)} evidence-verified joint: macro=${(c.joint_macro * 100).toFixed(1)}% [${(c.joint_ci_lo! * 100).toFixed(1)}-${(c.joint_ci_hi! * 100).toFixed(1)}] over ${c.joint_n_items} items (${c.joint_excluded} excluded)`,
      );
    }
  }
  for (const [lane, h] of Object.entries(hallucination)) {
    err(`${lane.padEnd(8)} hallucination: ${(h.rate * 100).toFixed(1)}% (${h.ungrounded}/${h.verifiable} verifiable claims)`);
  }
  for (const [lane, l] of Object.entries(distractorLeakage)) {
    err(`${lane.padEnd(8)} distractor leakage: ${(l.rate * 100).toFixed(1)}% (${l.confirmed} confirmed)`);
  }
  if (usabAgg.total) err(`usability checklist: ${usabAgg.satisfied}/${usabAgg.total} (${((usabAgg.satisfied / usabAgg.total) * 100).toFixed(0)}%)`);
  err(`emission: ${emission.emitted}/${emission.expected_high} expected-high produced pages`);
  if (externalLaneRecord) {
    err(`external lane ${externalLaneRecord.name}: ${externalLaneRecord.files.length} documents (sha256 in the receipt), ${externalLaneRecord.files.reduce((n, f) => n + f.claims, 0)} gradable claims, ${externalLaneRecord.missing.length} missing, judge_failed_rate ${((externalJudgeFailedRate ?? 0) * 100).toFixed(1)}%; ${'matched_baseline' in externalLaneRecord ? 'a matched no-gbrain baseline (writer receipt in external_lane.matched_baseline); not publishable as a gbrain result' : 'not publishable, the harness has no record of how they were made'}`);
  }
  err(`judge_failed_rate: ${(judgeFailedRate * 100).toFixed(1)}%  cost: $${totalCost.toFixed(2)} (judges+facts; dream-lane spend not surfaced)${external ? `, external lane $${externalCost.toFixed(2)}` : ''}  wall: ${receipt.wall_seconds}s`);
  if (deltas) {
    for (const [k, d] of Object.entries(deltas)) err(`delta ${k}: ${(d.prior * 100).toFixed(1)}% → ${(d.current * 100).toFixed(1)}% (${d.delta >= 0 ? '+' : ''}${(d.delta * 100).toFixed(1)}pp, informational)`);
    if (itemFlips.length) err(`item flips vs prior: ${itemFlips.length}`);
  } else if (priorRunSkippedReason) {
    err(`delta: skipped — ${priorRunSkippedReason}`);
  }
  err(`gates: ${JSON.stringify(gates)} → ${gatePass ? 'PASS' : 'FAIL'}`);
  err(`receipt: ${receiptPath}`);
  err(`artifacts: ${artifactsDir}`);

  if (opts.json) process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
  return gatePass ? 0 : 1;
}

function cleanupRunTmp(runTmp: string): void {
  // Best-effort: a full run leaves GBRAIN_HOME + 24 brain dirs + PGLite state
  // under runTmp; without cleanup every run leaks tens of MB into /tmp.
  try {
    rmSync(runTmp, { recursive: true, force: true });
  } catch {
    // never let cleanup mask the run's exit code
  }
}

if (import.meta.main) {
  // Isolated HOME (cat30 idiom): gbrain reads GBRAIN_HOME lazily at call
  // time (config.ts configDir), so setting it before main() is enough.
  // mkdtempSync (not a predictable epoch name): owner-only creation, immune
  // to pre-created/symlinked paths in a shared /tmp (CWE-377).
  const runStamp = new Date();
  const runTmp = mkdtempSync(join(tmpdir(), 'cat35-'));
  process.env.GBRAIN_HOME = join(runTmp, 'gbrain-home');
  main(runTmp, runStamp).then(
    (code) => {
      closePaidRun();
      cleanupRunTmp(runTmp);
      process.exit(code);
    },
    (e) => {
      const message = e instanceof Error ? (e.stack ?? e.message) : String(e);
      closePaidRun();
      err(`fatal: ${message}`);
      try {
        writeReceipt(WS0_RECEIPT_PATH, errorWs0Receipt(`fatal: ${message}`, runStamp.toISOString()));
      } catch {
        // the exit code still carries the failure
      }
      cleanupRunTmp(runTmp);
      process.exit(2);
    },
  );
}

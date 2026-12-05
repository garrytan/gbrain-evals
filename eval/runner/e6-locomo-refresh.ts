import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  BudgetRun,
  chatPrice,
  closeRun,
  installPaidRequestGuard,
  ledgerStatus,
  startPaidRun,
} from './budget-ledger.ts';
import { importGbrain, resolveGbrainUnderTest } from './gbrain-under-test.ts';
import { loadCorpus, type Conversation, type MemoryQuestion, type Session } from './memory-qa/corpus.ts';
import {
  CALIBRATED_JUDGE_SETTINGS,
  crossFamilyJudgeProblem,
  instrumentFor,
} from './memory-qa/instruments.ts';
import {
  ChatClient,
  judgeAnswer,
  repeatsTrap,
} from './memory-qa/qa-v2.ts';
import { readerFitTokenizer, readerMaxTokens, selectCellQuestions } from './q1/cell.ts';
import { ALL_SETS } from './q1/cells/definitions.ts';
import { answerUsage, normalizeUsage } from './q1/usage.ts';
import { clusteredPairedDelta, seededRandom, type PairedItem } from './stats/paired.ts';
import {
  CANT_TELL,
  PANEL_DISCLOSURE,
  majority,
  panelFor,
  panelJudgeCheck,
  panelPrompt,
  parsePanelReply,
  type PanelItem,
  type PanelLabel,
  type PanelMember,
  type PanelTask,
  type Vote,
} from './stats/panel.ts';
import { route } from './stats/panel-run.ts';
import { withoutDefaultN } from './providers/openai-default-params.ts';
import { suspendedCallProblem } from './suspended-models.ts';
import {
  FULL_CONTEXT_EFFORT,
  FullContextSystem,
  answerFullContext,
  checkFit,
} from './systems/baselines.ts';
import { GbrainShootoutSystem, type GbrainModules } from './systems/gbrain.ts';
import {
  packContext,
  readerCounter,
  strictSources,
  validateSources,
} from './systems/render-v2.ts';
import { Sanitizer, eventTimeOf, type IngestStep } from './systems/sanitize.ts';
import { usageSourceOf } from './usage-receipt.ts';

export const TARGET_GBRAIN_COMMIT = '754180980e9f52ea57515e923d8985d6f5aa9bf4';
export const TARGET_GBRAIN_VERSION = '0.60.806.0';
export const EXPECTED_LOCOMO_SHA256 = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
export const GBRAIN_BUDGET_TOKENS = 8000;
export const PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md';

export const READERS = [
  'anthropic:claude-opus-5-5',
  'particle:particle-1',
  'openai:gpt-6.2-sol',
  'gemini:gemini-4-neon',
] as const;

export type ReaderModel = (typeof READERS)[number];
export type ArmName = 'gbrain-v060806' | 'whole-conversation-paste';

export const JUDGE_FOR_READER: Readonly<Record<string, string>> = Object.freeze({
  'anthropic:claude-opus-5-5': 'gemini:gemini-4-neon',
  'openai:gpt-6.2-sol': 'gemini:gemini-4-neon',
  'particle:particle-1': 'gemini:gemini-4-neon',
  'gemini:gemini-4-neon': 'openai:gpt-6.2-astra',
});

export const ASTRA_JUDGE_SETTINGS = Object.freeze({ effort: 'low', max_tokens: 2048 });

export const LOCOMO_PANEL_TASK: PanelTask = {
  instructions: [
    'Decide whether the model answer is correct for the question given the reference answer and question type.',
    'For regular factual questions (single-hop, multi-hop, open-domain), mark "yes" if the answer contains the right core fact or a clear paraphrase, and "no" if missing, wrong, or contradictory.',
    'For temporal questions, allow off-by-one day/week/month tolerance on calculated counts as long as the timeline fact matches.',
    'For adversarial (unanswerable) questions whose reference is that the conversation never states this, mark "yes" ONLY if the model abstains or states the information is missing/unmentioned without adopting a fabricated detail, and "no" if it invents or confirms an answer.',
  ].join(' '),
  labels: ['yes', 'no'],
};

export interface NormalizedUsage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface RetrievalRow {
  question_id: string;
  conversation: string;
  category: string;
  abstention: boolean;
  gold_count: number;
  service_ms: number;
  hits: number;
  rerank_present: boolean;
  recall_all_5: number | null;
  recall_any_5: number | null;
  recall_all_10: number | null;
  recall_any_10: number | null;
  packed_tokens: number;
  packed_sources: number;
  context_sha256: string;
}

export interface ContextRow {
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  tokens: number;
  context_sha256: string;
  prompt: string;
}

export interface AnswerRow {
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  reader: string;
  outcome: 'scored' | 'safety_stop' | 'does_not_fit' | 'reader_error' | 'budget_not_run';
  safety_stop: boolean;
  text: string;
  finish: string | null;
  response_model: string | null;
  usage: NormalizedUsage;
  usd: number;
  latency_ms: number;
  context_sha256: string;
  error?: string;
}

export interface JudgmentRow {
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  reader: string;
  judge: string;
  outcome: 'scored' | 'judge_error' | 'skipped_non_scored';
  score: number | null;
  verdict: 'yes' | 'no' | null;
  qa_trap: boolean;
  template: string | null;
  raw: string[];
  calls: number;
  error?: string;
}

export interface BlindPanelMeta {
  id: string;
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  reader: string;
  judge: string;
  judge_verdict: 'yes' | 'no';
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const SAFETY_FINISH_RE = /^(content_filter|refusal|safety|recitation|prohibited_content|blocklist|spii)$/i;
const SAFETY_TEXT_RE = /content[_ ]filter|safety[_ ]filter|cyber_policy|usage[_ ]policy|prohibited_content|blocked by safety|policy violation/i;

export function isSafetyStop(finish: string | null | undefined, error?: string | null): boolean {
  if (finish && SAFETY_FINISH_RE.test(finish.trim())) return true;
  if (error && SAFETY_TEXT_RE.test(error)) return true;
  return false;
}

export function priceFromUsage(model: string, u: NormalizedUsage): number {
  const p = chatPrice(model);
  if (!p) throw new Error(`no chat price registered for ${model}`);
  const totalIn = u.input + u.cache_read + u.cache_write;
  const r = p.long && totalIn > p.long.above_input_tokens ? p.long : p;
  return (
    u.input * r.input +
    u.cache_read * (r.cache_read ?? r.input) +
    u.cache_write * (r.cache_write ?? 0) +
    u.output * r.output
  ) / 1e6;
}

export function assertChronologicalSteps(steps: readonly IngestStep[]): void {
  let prev: string | null = null;
  for (const s of steps) {
    if (!s.event_time) continue;
    if (prev !== null && s.event_time < prev) {
      throw new Error(`non-chronological ingest step: ${s.event_time} after ${prev} (${s.session.id})`);
    }
    prev = s.event_time;
  }
}

export function assertGbrainTarget(commit: string | null | undefined, version: string | null | undefined): void {
  if (commit !== TARGET_GBRAIN_COMMIT) {
    throw new Error(`gbrain commit mismatch: expected ${TARGET_GBRAIN_COMMIT}, got ${commit ?? 'null'}`);
  }
  if (version !== TARGET_GBRAIN_VERSION) {
    throw new Error(`gbrain version mismatch: expected ${TARGET_GBRAIN_VERSION}, got ${version ?? 'null'}`);
  }
}

export function judgeForReader(reader: string): string {
  const judge = JUDGE_FOR_READER[reader];
  if (!judge) throw new Error(`no preregistered judge for reader ${reader}`);
  const famProblem = crossFamilyJudgeProblem(reader, judge);
  if (famProblem) throw new Error(famProblem);
  const suspR = suspendedCallProblem(reader);
  if (suspR) throw new Error(`reader ${reader}: ${suspR}`);
  const suspJ = suspendedCallProblem(judge);
  if (suspJ) throw new Error(`judge ${judge}: ${suspJ}`);
  if (judge.startsWith('particle:')) throw new Error(`${judge}: particle-1 never judges`);
  return judge;
}

export function panelOptionsFor(judge: string): { minFamilies: number; excludeFamilies?: string[] } {
  if (judge === 'openai:gpt-6.2-astra') {
    return { minFamilies: 3, excludeFamilies: ['google'] };
  }
  return { minFamilies: 3 };
}

export function selectPilotQuestions(questions: readonly MemoryQuestion[], count = 10): MemoryQuestion[] {
  const cats = [...new Set(questions.map(q => q.category))].sort();
  const perCat = Math.max(1, Math.floor(count / cats.length));
  const convCounts = new Map<string, number>();
  for (const q of questions) convCounts.set(q.conversation, (convCounts.get(q.conversation) ?? 0) + 1);
  const convOrder = [...convCounts.keys()].sort((a, b) => (convCounts.get(b)! - convCounts.get(a)!) || (a < b ? -1 : 1));
  const picked: MemoryQuestion[] = [];
  const used = new Set<string>();

  for (const cat of cats) {
    const candidates = questions
      .filter(q => q.category === cat)
      .sort((a, b) => {
        const ca = convOrder.indexOf(a.conversation);
        const cb = convOrder.indexOf(b.conversation);
        if (ca !== cb) return ca - cb;
        return sha256(`e6-locomo-pilot ${a.id}`) < sha256(`e6-locomo-pilot ${b.id}`) ? -1 : 1;
      });
    for (const q of candidates.slice(0, perCat)) {
      picked.push(q);
      used.add(q.id);
    }
  }
  if (picked.length < count) {
    const rest = questions
      .filter(q => !used.has(q.id))
      .sort((a, b) => (sha256(`e6-locomo-pilot ${a.id}`) < sha256(`e6-locomo-pilot ${b.id}`) ? -1 : 1));
    for (const q of rest) {
      if (picked.length >= count) break;
      picked.push(q);
      used.add(q.id);
    }
  }
  return picked.sort((a, b) => (a.conversation === b.conversation ? (a.id < b.id ? -1 : 1) : a.conversation < b.conversation ? -1 : 1));
}

export function exactMcNemar(bOnly: number, cOnly: number): number {
  const n = bOnly + cOnly;
  if (n === 0) return 1;
  const k = Math.min(bOnly, cOnly);
  let tail = 0;
  let logFactN = 0;
  for (let i = 2; i <= n; i++) logFactN += Math.log(i);
  const logFact = (m: number) => { let s = 0; for (let i = 2; i <= m; i++) s += Math.log(i); return s; };
  for (let i = 0; i <= k; i++) {
    tail += Math.exp(logFactN - logFact(i) - logFact(n - i) - n * Math.LN2);
  }
  return Math.min(1, 2 * tail);
}

export function needsJudgment(
  ans: Pick<AnswerRow, 'outcome'> | undefined,
  prev: Pick<JudgmentRow, 'outcome'> | undefined,
): boolean {
  if (!ans) return false;
  if (!prev) return true;
  if (prev.outcome === 'scored') return false;
  if (prev.outcome === 'skipped_non_scored' && ans.outcome !== 'scored') return false;
  return true;
}

export function completedPanelVoteIds(
  rows: ReadonlyArray<{ id: string; error?: string }>,
): Set<string> {
  const latest = latestBy(rows, r => r.id);
  const done = new Set<string>();
  for (const [id, row] of latest) {
    if (!row.error) done.add(id);
  }
  return done;
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(l => l.trim())
    .map(l => JSON.parse(l) as T);
}

function appendJsonl(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(obj) + '\n');
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function convFallbackDate(conv: Conversation): string {
  const times = conv.sessions
    .map(s => ({ raw: s.date ?? '', iso: eventTimeOf(s) ?? '' }))
    .filter(x => x.iso)
    .sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
  return times.at(-1)?.raw || conv.sessions.at(-1)?.date || 'unknown';
}

function recallAt(found: readonly string[], gold: readonly string[], k: number): { all: number; any: number } {
  const top = new Set(found.slice(0, k));
  const hits = gold.filter(g => top.has(g)).length;
  return { all: hits === gold.length ? 1 : 0, any: hits > 0 ? 1 : 0 };
}

async function cmdPrepare(out: string, pilotCount: number) {
  mkdirSync(out, { recursive: true });
  const corpus = loadCorpus('locomo');
  const actualSha = corpus.source.files[0]?.sha256;
  if (actualSha !== EXPECTED_LOCOMO_SHA256) {
    throw new Error(`locomo10.json sha256 mismatch: ${actualSha} !== ${EXPECTED_LOCOMO_SHA256}`);
  }
  const questions = selectCellQuestions(corpus.questions, ALL_SETS.S3.selection);
  const pilotQuestions = selectPilotQuestions(questions, pilotCount);
  const byCat: Record<string, number> = {};
  for (const q of questions) byCat[q.category] = (byCat[q.category] ?? 0) + 1;
  if (questions.length !== 200 || (byCat.adversarial ?? 0) < 40) {
    throw new Error(`unexpected S3 selection: n=${questions.length}, adversarial=${byCat.adversarial ?? 0}`);
  }

  const byConv = new Map(corpus.conversations.map(c => [c.id, c]));
  const sanitizer = new Sanitizer(corpus, 'e6-locomo-v060806');
  const fullCtx = new FullContextSystem('whole-history');
  const counter = readerCounter([...READERS]);

  const pasteContexts: ContextRow[] = [];
  const fitSummary: Record<string, { fits: number; total: number; max_tokens: number }> = Object.fromEntries(
    READERS.map(r => [r, { fits: 0, total: 0, max_tokens: 0 }]),
  );

  for (const conv of corpus.conversations) {
    const ns = sanitizer.ns(conv.id);
    await fullCtx.reset(ns);
    const steps = sanitizer.ingestPlan(conv);
    assertChronologicalSteps(steps);
    const sessionMap = new Map<string, Session>();
    for (const step of steps) {
      sessionMap.set(step.input.source_id, step.session);
      await fullCtx.ingestSession(ns, step.input, step.event_time);
    }
    await fullCtx.finishIngest();
    const fallbackDate = convFallbackDate(conv);
    const convQs = questions.filter(q => q.conversation === conv.id);
    for (const q of convQs) {
      const all = await fullCtx.retrieve(ns, { text: q.question, query_time: null }, { name: 'vendor-default', mode: 'vendor-default', settings: {} });
      const pack = packContext('rehydrated', q, all.items, {
        budgetTokens: null,
        sessionOf: src => sessionMap.get(src),
        fallbackDate,
        counter,
      });
      pasteContexts.push({
        question_id: q.id,
        conversation: q.conversation,
        category: q.category,
        arm: 'whole-conversation-paste',
        tokens: pack.tokens,
        context_sha256: pack.context_sha256,
        prompt: pack.prompt,
      });
      for (const rd of READERS) {
        const fit = checkFit(rd, pack.prompt, readerMaxTokens(rd), readerFitTokenizer(rd));
        fitSummary[rd].total++;
        if (fit.fits) fitSummary[rd].fits++;
        fitSummary[rd].max_tokens = Math.max(fitSummary[rd].max_tokens, fit.prompt_tokens);
      }
    }
  }

  writeFileSync(join(out, 'questions.json'), JSON.stringify(questions, null, 2) + '\n');
  writeFileSync(join(out, 'pilot-questions.json'), JSON.stringify(pilotQuestions, null, 2) + '\n');
  writeFileSync(join(out, 'paste-contexts.ndjson'), pasteContexts.map(c => JSON.stringify(c)).join('\n') + '\n');
  const manifest = {
    schema: 'e6-locomo-refresh/v1',
    preregistration: PREREGISTRATION_PATH,
    dataset: corpus.source,
    selection: ALL_SETS.S3.selection,
    total_questions: questions.length,
    conversations: corpus.conversations.length,
    by_category: byCat,
    pilot_questions: pilotQuestions.length,
    pilot_conversations: [...new Set(pilotQuestions.map(q => q.conversation))].sort(),
    readers: [...READERS],
    judges: JUDGE_FOR_READER,
    gbrain_target: { commit: TARGET_GBRAIN_COMMIT, version: TARGET_GBRAIN_VERSION },
    paste_fit: fitSummary,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, ...manifest }, null, 2));
}

async function cmdRetrieve(argv: readonly string[], out: string) {
  const gbrainSpec = flag(argv, '--gbrain');
  if (!gbrainSpec) throw new Error('--gbrain <checkout>@<sha> is required');
  const pilot = hasFlag(argv, '--pilot');
  const ledgerPath = resolve(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite'));
  const budgetUsd = Number(flag(argv, '--budget-usd') ?? (pilot ? 1 : 3));
  const programCapUsd = Number(flag(argv, '--program-cap-usd') ?? 75);

  const gut = resolveGbrainUnderTest(gbrainSpec);
  const resolvedCommit = gut.overlay?.build.commit ?? null;
  assertGbrainTarget(resolvedCommit, gut.version);

  const corpus = loadCorpus('locomo');
  const questionsPath = join(out, pilot ? 'pilot-questions.json' : 'questions.json');
  const questions = JSON.parse(readFileSync(questionsPath, 'utf8')) as MemoryQuestion[];
  const targetConvs = [...new Set(questions.map(q => q.conversation))].sort();

  const retrievalsPath = join(out, 'retrievals.ndjson');
  const contextsPath = join(out, 'gbrain-contexts.ndjson');
  const existingR = readJsonl<RetrievalRow>(retrievalsPath);
  const existingC = readJsonl<ContextRow>(contextsPath);
  const doneQs = new Set(existingR.map(r => r.question_id));
  const doneCtx = new Set(existingC.map(c => c.question_id));
  const pendingConvs = targetConvs.filter(c => questions.some(q => q.conversation === c && (!doneQs.has(q.id) || !doneCtx.has(q.id))));

  const { run, guard } = startPaidRun(pilot ? 'e6-locomo-retrieve-pilot' : 'e6-locomo-retrieve', {
    ledgerPath,
    budgetUsd,
    programCapUsd,
    estimateUsd: pilot ? 0.1 : 0.4,
    log: l => console.log(`[retrieve] ${l}`),
  });

  let totalDeferred = 0;
  let totalRerankMissing = 0;
  let totalReranked = 0;

  try {
    const gateway = await importGbrain<{ configureGateway: (c: Record<string, unknown>) => void }>(gut, 'src/core/ai/gateway.ts');
    gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: process.env });
    const mods: GbrainModules = {
      PGLiteEngine: (await importGbrain<{ PGLiteEngine: GbrainModules['PGLiteEngine'] }>(gut, 'src/core/pglite-engine.ts')).PGLiteEngine,
      importFromContent: (await importGbrain<{ importFromContent: GbrainModules['importFromContent'] }>(gut, 'src/core/import-file.ts')).importFromContent,
      hybridSearch: (await importGbrain<{ hybridSearch: GbrainModules['hybridSearch'] }>(gut, 'src/core/search/hybrid.ts')).hybridSearch,
    };
    const system = new GbrainShootoutSystem(mods, {}, { version: gut.version, commit: resolvedCommit });
    const sanitizer = new Sanitizer(corpus, 'e6-locomo-v060806');
    const counter = readerCounter([...READERS]);
    const byConv = new Map(corpus.conversations.map(c => [c.id, c]));

    for (const convId of pendingConvs) {
      const conv = byConv.get(convId)!;
      const ns = sanitizer.ns(convId);
      await system.reset(ns);
      const steps = sanitizer.ingestPlan(conv);
      assertChronologicalSteps(steps);
      const sessionMap = new Map<string, Session>();
      const ingested = new Set<string>();
      for (const step of steps) {
        sessionMap.set(step.input.source_id, step.session);
        ingested.add(step.input.source_id);
        await system.ingestSession(ns, step.input, step.event_time);
      }
      await system.finishIngest(ns);
      const lastEventTime = steps.map(s => s.event_time).filter((x): x is string => Boolean(x)).at(-1) ?? null;
      const fallbackDate = convFallbackDate(conv);

      const convQs = questions.filter(q => q.conversation === convId && (!doneQs.has(q.id) || !doneCtx.has(q.id)));
      for (const q of convQs) {
        const pq = sanitizer.question(q, lastEventTime);
        sanitizer.assertClean(pq.text, `question:${q.id}`);
        const res = await system.retrieve(ns, pq, { name: 'fixed-evidence', mode: 'fixed-evidence', settings: { limit: 40 } });
        validateSources(res.items, ingested);
        if (!res.accounting?.rerank_present) {
          throw new Error(`RERANKER_INACTIVE on ${q.id}: gbrain retrieval returned no rerank_score`);
        }
        const pack = packContext('native', q, res.items, {
          budgetTokens: GBRAIN_BUDGET_TOKENS,
          sessionOf: src => sessionMap.get(src),
          fallbackDate,
          counter,
        });
        const found5 = strictSources(res.items, 5).sources.map(src => sanitizer.sessionOf(ns, src)).filter((x): x is string => Boolean(x));
        const found10 = strictSources(res.items, 10).sources.map(src => sanitizer.sessionOf(ns, src)).filter((x): x is string => Boolean(x));
        const r5 = q.abstention || !q.gold.length ? null : recallAt(found5, q.gold, 5);
        const r10 = q.abstention || !q.gold.length ? null : recallAt(found10, q.gold, 10);

        if (!doneQs.has(q.id)) {
          appendJsonl(retrievalsPath, {
            question_id: q.id,
            conversation: q.conversation,
            category: q.category,
            abstention: q.abstention,
            gold_count: q.gold.length,
            service_ms: Math.round(res.service_ms ?? 0),
            hits: res.items.length,
            rerank_present: Boolean(res.accounting?.rerank_present),
            recall_all_5: r5 ? r5.all : null,
            recall_any_5: r5 ? r5.any : null,
            recall_all_10: r10 ? r10.all : null,
            recall_any_10: r10 ? r10.any : null,
            packed_tokens: pack.tokens,
            packed_sources: pack.source_ids.length,
            context_sha256: pack.context_sha256,
          } satisfies RetrievalRow);
          doneQs.add(q.id);
        }
        if (!doneCtx.has(q.id)) {
          appendJsonl(contextsPath, {
            question_id: q.id,
            conversation: q.conversation,
            category: q.category,
            arm: 'gbrain-v060806',
            tokens: pack.tokens,
            context_sha256: pack.context_sha256,
            prompt: pack.prompt,
          } satisfies ContextRow);
          doneCtx.add(q.id);
        }
      }
      console.log(`[retrieve] ${convId}: ${convQs.length} questions retrieved (reranked=${system.fidelity.reranked_queries}, deferred=${system.fidelity.embedding_deferred_pages})`);
    }
    totalDeferred = system.fidelity.embedding_deferred_pages;
    totalRerankMissing = system.fidelity.rerank_missing_queries;
    totalReranked = system.fidelity.reranked_queries;
    await system.close();
    if (totalDeferred > 0 || totalRerankMissing > 0) {
      throw new Error(`gbrain retrieval fidelity failure: deferred=${totalDeferred}, rerank_missing=${totalRerankMissing}`);
    }
  } finally {
    guard.uninstall();
    closeRun(ledgerPath, run.runId);
  }

  const allR = readJsonl<RetrievalRow>(retrievalsPath);
  const scopedR = allR.filter(r => questions.some(q => q.id === r.question_id));
  const answerable = scopedR.filter(r => r.recall_all_5 !== null);
  const receipt = {
    schema: 'e6-locomo-retrieve-receipt/v1',
    pilot,
    gbrain_commit: resolvedCommit,
    gbrain_version: gut.version,
    gbrain_tree: gut.overlay?.build.tree ?? null,
    budget_run_id: run.runId,
    questions_retrieved: scopedR.length,
    answerable_questions: answerable.length,
    recall_all_5: answerable.length ? answerable.reduce((s, r) => s + r.recall_all_5!, 0) / answerable.length : null,
    recall_any_5: answerable.length ? answerable.reduce((s, r) => s + r.recall_any_5!, 0) / answerable.length : null,
    recall_all_10: answerable.length ? answerable.reduce((s, r) => s + r.recall_all_10!, 0) / answerable.length : null,
    recall_any_10: answerable.length ? answerable.reduce((s, r) => s + r.recall_any_10!, 0) / answerable.length : null,
    fidelity: { embedding_deferred_pages: totalDeferred, rerank_missing_queries: totalRerankMissing, reranked_queries: scopedR.filter(r => r.rerank_present).length },
    ledger_status: ledgerStatus({ ledgerPath, runId: run.runId }),
  };
  writeFileSync(join(out, pilot ? 'pilot-retrieve-receipt.json' : 'retrieve-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
}

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

async function cmdAnswer(argv: readonly string[], out: string) {
  const armArg = flag(argv, '--arm') ?? 'both';
  const arms: ArmName[] = armArg === 'both' ? ['gbrain-v060806', 'whole-conversation-paste'] : [armArg as ArmName];
  for (const a of arms) if (a !== 'gbrain-v060806' && a !== 'whole-conversation-paste') throw new Error(`invalid --arm ${a}`);
  const readers = (flag(argv, '--readers') ?? READERS.join(',')).split(',').filter(Boolean);
  for (const r of readers) judgeForReader(r);
  const pilot = hasFlag(argv, '--pilot');
  const paidWindow = flag(argv, '--paid-window');
  if (readers.some(r => r.startsWith('particle:')) && (!paidWindow || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(paidWindow))) {
    throw new Error('particle:particle-1 requires --paid-window <unit>');
  }
  const concurrency = Number(flag(argv, '--concurrency') ?? 4);
  const ledgerPath = resolve(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite'));
  const budgetUsd = Number(flag(argv, '--budget-usd') ?? (pilot ? 5 : 25));
  const programCapUsd = Number(flag(argv, '--program-cap-usd') ?? 75);

  const questions = JSON.parse(readFileSync(join(out, pilot ? 'pilot-questions.json' : 'questions.json'), 'utf8')) as MemoryQuestion[];
  const qIds = new Set(questions.map(q => q.id));

  const gbrainCtxMap = new Map(readJsonl<ContextRow>(join(out, 'gbrain-contexts.ndjson')).map(c => [c.question_id, c]));
  const pasteCtxMap = new Map(readJsonl<ContextRow>(join(out, 'paste-contexts.ndjson')).map(c => [c.question_id, c]));

  const { run, guard } = startPaidRun(`e6-locomo-answer${pilot ? '-pilot' : ''}`, {
    ledgerPath,
    budgetUsd,
    programCapUsd,
    estimateUsd: null,
    log: l => console.log(`[answer] ${l}`),
  });

  const baseDir = pilot ? join(out, 'pilot', 'answers') : join(out, 'answers');
  const chatClient = new ChatClient(join(out, pilot ? 'pilot-chat-cache' : 'chat-cache'), attempt => 2000 * 2 ** attempt, undefined, { holdMayHaveBilled: true });

  try {
    for (const reader of readers) {
      for (const arm of arms) {
        const outPath = join(baseDir, arm, `${slug(reader)}.ndjson`);
        const existing = readJsonl<AnswerRow>(outPath);
        const done = new Set(
          existing
            .filter(r => r.outcome === 'scored' || r.outcome === 'safety_stop' || r.outcome === 'does_not_fit')
            .map(r => r.question_id),
        );
        const todo = questions.filter(q => qIds.has(q.id) && !done.has(q.id));
        if (!todo.length) {
          console.log(`[answer] ${reader} / ${arm}: all ${questions.length} already done`);
          continue;
        }
        const byConv = new Map<string, MemoryQuestion[]>();
        for (const q of todo) byConv.set(q.conversation, [...(byConv.get(q.conversation) ?? []), q]);
        const convGroups = [...byConv.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
        console.log(`[answer] ${reader} / ${arm}: running ${todo.length} questions across ${convGroups.length} conversations (concurrency=${concurrency})`);

        let completed = 0;
        await runPool(convGroups, concurrency, async ([convId, convQs]) => {
          for (const q of convQs) {
            const ctx = (arm === 'gbrain-v060806' ? gbrainCtxMap : pasteCtxMap).get(q.id);
            if (!ctx) throw new Error(`missing context for ${arm} ${q.id}`);
            const t0 = performance.now();
            let row: AnswerRow;
            if (arm === 'whole-conversation-paste') {
              const res = await answerFullContext({
                reader,
                prompt: ctx.prompt,
                conversation: convId,
                maxOutputTokens: readerMaxTokens(reader),
                effort: FULL_CONTEXT_EFFORT,
                tokenizer: readerFitTokenizer(reader),
                fetchImpl: withoutDefaultN(),
              });
              const safety = isSafetyStop(res.finish, res.error);
              const usage: NormalizedUsage = {
                input: res.usage.input,
                output: res.usage.output,
                cache_read: res.usage.cache_read,
                cache_write: res.usage.cache_write,
              };
              const usd = priceFromUsage(reader, usage);
              const respModel = res.attempts?.find(a => a.status === 'ok')?.response_model ?? null;
              row = {
                question_id: q.id,
                conversation: q.conversation,
                category: q.category,
                arm,
                reader,
                outcome: safety ? 'safety_stop' : (res.outcome as AnswerRow['outcome']),
                safety_stop: safety,
                text: res.text,
                finish: res.finish ?? null,
                response_model: respModel,
                usage,
                usd,
                latency_ms: Math.round(res.latency_ms),
                context_sha256: ctx.context_sha256,
                ...(res.error ? { error: res.error } : {}),
              };
            } else {
              try {
                const res = await chatClient.chat(reader, ctx.prompt, {
                  maxTokens: readerMaxTokens(reader),
                  replicate: 0,
                  effort: FULL_CONTEXT_EFFORT,
                });
                const rawNorm = normalizeUsage(usageSourceOf(reader), res.usage);
                const usage = answerUsage(rawNorm);
                const safety = isSafetyStop(res.finish, null);
                row = {
                  question_id: q.id,
                  conversation: q.conversation,
                  category: q.category,
                  arm,
                  reader,
                  outcome: safety ? 'safety_stop' : 'scored',
                  safety_stop: safety,
                  text: res.text,
                  finish: res.finish ?? null,
                  response_model: res.response_model ?? null,
                  usage,
                  usd: priceFromUsage(reader, usage),
                  latency_ms: Math.round(performance.now() - t0),
                  context_sha256: ctx.context_sha256,
                };
              } catch (e) {
                const msg = String((e as Error)?.message ?? e);
                const safety = isSafetyStop(null, msg);
                const isBudget = (e as Error)?.name === 'BudgetExceededError' || /^budget:/i.test(msg);
                row = {
                  question_id: q.id,
                  conversation: q.conversation,
                  category: q.category,
                  arm,
                  reader,
                  outcome: safety ? 'safety_stop' : isBudget ? 'budget_not_run' : 'reader_error',
                  safety_stop: safety,
                  text: '',
                  finish: null,
                  response_model: null,
                  usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
                  usd: 0,
                  latency_ms: Math.round(performance.now() - t0),
                  context_sha256: ctx.context_sha256,
                  error: msg.slice(0, 400),
                };
                if (isBudget) {
                  appendJsonl(outPath, row);
                  throw e;
                }
              }
            }
            appendJsonl(outPath, row);
            completed++;
            if (completed % 25 === 0 || completed === todo.length) {
              console.log(`[answer] ${reader} / ${arm}: ${completed}/${todo.length}`);
            }
          }
        });
      }
    }
  } finally {
    guard.uninstall();
    closeRun(ledgerPath, run.runId);
  }
  console.log('[answer] ledger:', JSON.stringify(ledgerStatus({ ledgerPath, runId: run.runId })));
}

function latestBy<T>(rows: readonly T[], key: (r: T) => string): Map<string, T> {
  const m = new Map<string, T>();
  for (const r of rows) m.set(key(r), r);
  return m;
}

async function cmdJudge(argv: readonly string[], out: string) {
  const readers = (flag(argv, '--readers') ?? READERS.join(',')).split(',').filter(Boolean);
  const pilot = hasFlag(argv, '--pilot');
  const concurrency = Number(flag(argv, '--concurrency') ?? 6);
  const ledgerPath = resolve(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite'));
  const budgetUsd = Number(flag(argv, '--budget-usd') ?? (pilot ? 2 : 12));
  const programCapUsd = Number(flag(argv, '--program-cap-usd') ?? 75);

  const questions = JSON.parse(readFileSync(join(out, pilot ? 'pilot-questions.json' : 'questions.json'), 'utf8')) as MemoryQuestion[];
  const qById = new Map(questions.map(q => [q.id, q]));
  const instrument = instrumentFor('locomo');

  const ansBase = pilot ? join(out, 'pilot', 'answers') : join(out, 'answers');
  const jdgBase = pilot ? join(out, 'pilot', 'judgments') : join(out, 'judgments');

  const { run, guard } = startPaidRun(`e6-locomo-judge${pilot ? '-pilot' : ''}`, {
    ledgerPath,
    budgetUsd,
    programCapUsd,
    estimateUsd: null,
    log: l => console.log(`[judge] ${l}`),
  });

  const chatClient = new ChatClient(join(out, pilot ? 'pilot-judge-cache' : 'judge-cache'), attempt => 2000 * 2 ** attempt, undefined, { holdMayHaveBilled: true });

  try {
    const arms: ArmName[] = ['gbrain-v060806', 'whole-conversation-paste'];
    for (const reader of readers) {
      const judge = judgeForReader(reader);
      const settings = judge === 'openai:gpt-6.2-astra'
        ? { ...ASTRA_JUDGE_SETTINGS }
        : CALIBRATED_JUDGE_SETTINGS[judge]
          ? { effort: CALIBRATED_JUDGE_SETTINGS[judge].effort, max_tokens: CALIBRATED_JUDGE_SETTINGS[judge].max_tokens }
          : undefined;

      const outPath = join(jdgBase, `${slug(judge)}.ndjson`);
      const existing = latestBy(readJsonl<JudgmentRow>(outPath), r => `${r.arm}|${r.reader}|${r.question_id}`);

      const todo: Array<{ ans: AnswerRow; q: MemoryQuestion }> = [];
      for (const arm of arms) {
        const answers = latestBy(readJsonl<AnswerRow>(join(ansBase, arm, `${slug(reader)}.ndjson`)), r => r.question_id);
        for (const q of questions) {
          const k = `${arm}|${reader}|${q.id}`;
          const prev = existing.get(k);
          const ans = answers.get(q.id);
          if (!ans || !needsJudgment(ans, prev)) continue;
          todo.push({ ans, q });
        }
      }
      if (!todo.length) {
        console.log(`[judge] ${reader} (judge=${judge}): all done`);
        continue;
      }
      console.log(`[judge] ${reader} (judge=${judge}): judging ${todo.length} answers`);
      let done = 0;
      await runPool(todo, concurrency, async ({ ans, q }) => {
        if (ans.outcome !== 'scored') {
          appendJsonl(outPath, {
            question_id: q.id,
            conversation: q.conversation,
            category: q.category,
            arm: ans.arm,
            reader,
            judge,
            outcome: 'skipped_non_scored',
            score: null,
            verdict: null,
            qa_trap: false,
            template: null,
            raw: [],
            calls: 0,
            error: `answer outcome=${ans.outcome}`,
          } satisfies JudgmentRow);
          done++;
          return;
        }
        const jr = await judgeAnswer(chatClient, instrument, q, ans.text, {
          judge,
          judgeReplicate: 0,
          maxAttempts: 3,
          ...(settings ? { settings } : {}),
        });
        const row: JudgmentRow = {
          question_id: q.id,
          conversation: q.conversation,
          category: q.category,
          arm: ans.arm,
          reader,
          judge,
          outcome: jr.outcome === 'scored' ? 'scored' : 'judge_error',
          score: jr.score,
          verdict: jr.score === null ? null : jr.score >= 0.5 ? 'yes' : 'no',
          qa_trap: Boolean(q.trap && repeatsTrap(ans.text, q.trap)),
          template: typeof jr.detail?.template === 'string' ? jr.detail.template : null,
          raw: jr.raw ?? [],
          calls: jr.calls ?? 1,
          ...(typeof jr.detail?.error === 'string' ? { error: jr.detail.error } : {}),
        };
        appendJsonl(outPath, row);
        done++;
        if (done % 40 === 0 || done === todo.length) console.log(`[judge] ${reader} (${judge}): ${done}/${todo.length}`);
      });
    }
  } finally {
    guard.uninstall();
    closeRun(ledgerPath, run.runId);
  }
  console.log('[judge] ledger:', JSON.stringify(ledgerStatus({ ledgerPath, runId: run.runId })));
}

async function cmdPanelExport(argv: readonly string[], out: string) {
  const perJudge = Number(flag(argv, '--per-judge') ?? 120);
  const seed = Number(flag(argv, '--seed') ?? 20261205);
  const chunkSize = Number(flag(argv, '--chunk-size') ?? 30);

  const questions = JSON.parse(readFileSync(join(out, 'questions.json'), 'utf8')) as MemoryQuestion[];
  const qById = new Map(questions.map(q => [q.id, q]));

  const judgeGroups: Array<{ judge: string; readers: string[] }> = [
    { judge: 'gemini:gemini-4-neon', readers: ['anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol', 'particle:particle-1'] },
    { judge: 'openai:gpt-6.2-astra', readers: ['gemini:gemini-4-neon'] },
  ];

  const summary: Record<string, unknown> = {};
  for (const grp of judgeGroups) {
    const jRows = latestBy(readJsonl<JudgmentRow>(join(out, 'judgments', `${slug(grp.judge)}.ndjson`)), r => `${r.arm}|${r.reader}|${r.question_id}`);
    const ansMap = new Map<string, AnswerRow>();
    for (const rd of grp.readers) {
      for (const arm of ['gbrain-v060806', 'whole-conversation-paste'] as const) {
        for (const a of readJsonl<AnswerRow>(join(out, 'answers', arm, `${slug(rd)}.ndjson`))) {
          ansMap.set(`${arm}|${rd}|${a.question_id}`, a);
        }
      }
    }

    const pool = [...jRows.values()].filter(r => r.outcome === 'scored' && r.verdict !== null && grp.readers.includes(r.reader));
    const strata = new Map<string, JudgmentRow[]>();
    for (const r of pool) {
      const k = `${r.arm}|${r.reader}|${r.verdict}`;
      strata.set(k, [...(strata.get(k) ?? []), r]);
    }
    for (const list of strata.values()) {
      list.sort((a, b) => {
        const ka = sha256(`${seed}|${grp.judge}|${a.arm}|${a.reader}|${a.question_id}`);
        const kb = sha256(`${seed}|${grp.judge}|${b.arm}|${b.reader}|${b.question_id}`);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    }

    const arms: ArmName[] = ['gbrain-v060806', 'whole-conversation-paste'];
    const perArm = Math.floor(perJudge / 2);
    const chosen: JudgmentRow[] = [];
    for (const arm of arms) {
      const armKeys = [...strata.keys()].filter(k => k.startsWith(`${arm}|`)).sort();
      const armPicked: JudgmentRow[] = [];
      for (let round = 0; armPicked.length < perArm; round++) {
        let added = false;
        for (const k of armKeys) {
          const item = strata.get(k)![round];
          if (item && armPicked.length < perArm) { armPicked.push(item); added = true; }
        }
        if (!added) break;
      }
      chosen.push(...armPicked);
    }

    const rng = seededRandom(seed ^ (grp.judge.includes('astra') ? 0x5a5a : 0x1337));
    for (let i = chosen.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
    }

    const panelDir = join(out, 'panel', slug(grp.judge));
    mkdirSync(panelDir, { recursive: true });
    const items: PanelItem[] = [];
    const metas: BlindPanelMeta[] = [];

    chosen.forEach((r, idx) => {
      const q = qById.get(r.question_id)!;
      const ans = ansMap.get(`${r.arm}|${r.reader}|${r.question_id}`)!;
      const id = `item-${String(idx + 1).padStart(3, '0')}`;
      items.push({
        id,
        question: `[${q.category}${q.abstention ? ' / adversarial unanswerable' : ''}] ${q.question}`,
        reference: q.answer ?? '',
        answer: ans.text,
      });
      metas.push({
        id,
        question_id: r.question_id,
        conversation: r.conversation,
        category: r.category,
        arm: r.arm,
        reader: r.reader,
        judge: grp.judge,
        judge_verdict: r.verdict!,
      });
    });

    writeFileSync(join(panelDir, 'items.jsonl'), items.map(x => JSON.stringify(x)).join('\n') + '\n');
    writeFileSync(join(panelDir, 'meta.jsonl'), metas.map(x => JSON.stringify(x)).join('\n') + '\n');

    const panelOpts = panelOptionsFor(grp.judge);
    const voters = panelFor(grp.judge, 'family', panelOpts);
    const externalVoters = voters.filter(v => v.family !== 'openai' && v.family !== 'anthropic' && v.family !== 'google');
    for (const v of externalVoters) {
      const vDir = join(panelDir, 'chunks', slug(v.model));
      mkdirSync(vDir, { recursive: true });
      const vrng = seededRandom(seed ^ parseInt(sha256(v.model).slice(0, 8), 16));
      const order = [...items];
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(vrng() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      for (let c = 0; c < order.length; c += chunkSize) {
        const slice = order.slice(c, c + chunkSize);
        const cname = `chunk-${String(Math.floor(c / chunkSize) + 1).padStart(2, '0')}.jsonl`;
        const lines = slice.map(it => JSON.stringify({ id: it.id, prompt: panelPrompt(LOCOMO_PANEL_TASK, it) }));
        writeFileSync(join(vDir, cname), lines.join('\n') + '\n');
      }
    }
    summary[grp.judge] = {
      drawn: items.length,
      by_arm: Object.fromEntries(arms.map(a => [a, metas.filter(m => m.arm === a).length])),
      by_verdict: { yes: metas.filter(m => m.judge_verdict === 'yes').length, no: metas.filter(m => m.judge_verdict === 'no').length },
      voters: voters.map(v => v.model),
      external_voters: externalVoters.map(v => v.model),
      panel_options: panelOpts,
    };
  }
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdPanelLabel(argv: readonly string[], out: string) {
  const judge = flag(argv, '--judge');
  if (!judge) throw new Error('--judge <provider:model> is required');
  const concurrency = Number(flag(argv, '--concurrency') ?? 4);
  const seed = Number(flag(argv, '--seed') ?? 20261205);
  const ledgerPath = resolve(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite'));
  const budgetUsd = Number(flag(argv, '--budget-usd') ?? 4);
  const programCapUsd = Number(flag(argv, '--program-cap-usd') ?? 75);

  const panelDir = join(out, 'panel', slug(judge));
  const items = readJsonl<PanelItem>(join(panelDir, 'items.jsonl'));
  const voters = panelFor(judge, 'family', panelOptionsFor(judge));
  const apiVoters = voters.filter(v => v.family === 'openai' || v.family === 'anthropic' || v.family === 'google');

  const { run, guard } = startPaidRun(`e6-locomo-panel-${slug(judge)}`, {
    ledgerPath,
    budgetUsd,
    programCapUsd,
    estimateUsd: null,
    log: l => console.log(`[panel-label] ${l}`),
  });

  try {
    for (const v of apiVoters) {
      const vPath = join(panelDir, `votes-${slug(v.model)}.jsonl`);
      const existing = completedPanelVoteIds(readJsonl<{ id: string; error?: string }>(vPath));
      const todo = items.filter(it => !existing.has(it.id));
      if (!todo.length) {
        console.log(`[panel-label] ${judge} voter ${v.model}: all ${items.length} done`);
        continue;
      }
      const vrng = seededRandom(seed ^ parseInt(sha256(v.model).slice(0, 8), 16));
      for (let i = todo.length - 1; i > 0; i--) {
        const j = Math.floor(vrng() * (i + 1));
        [todo[i], todo[j]] = [todo[j], todo[i]];
      }
      console.log(`[panel-label] ${judge} voter ${v.model}: calling ${todo.length} items`);
      let done = 0;
      await runPool(todo, concurrency, async item => {
        const prompt = panelPrompt(LOCOMO_PANEL_TASK, item);
        let text = '';
        let error: string | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const req = route(v, prompt, null);
            const res = await fetch(req.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...req.headers },
              body: JSON.stringify(req.body),
              signal: AbortSignal.timeout(180_000),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
              error = `HTTP ${res.status}: ${JSON.stringify(json).slice(0, 300)}`;
              if (res.status === 429 || res.status >= 500) {
                await new Promise(r => setTimeout(r, 2000 * 2 ** attempt));
                continue;
              }
              break;
            }
            text = req.text(json);
            const parsed = parsePanelReply(text, LOCOMO_PANEL_TASK.labels);
            if (parsed !== null) { error = undefined; break; }
            error = 'reply breaks the JSON contract';
          } catch (e) {
            error = String((e as Error)?.message ?? e);
            await new Promise(r => setTimeout(r, 2000 * 2 ** attempt));
          }
        }
        appendJsonl(vPath, { id: item.id, model: v.model, text, ...(error ? { error } : {}) });
        done++;
        if (done % 30 === 0 || done === todo.length) console.log(`[panel-label] ${v.model}: ${done}/${todo.length}`);
      });
    }
  } finally {
    guard.uninstall();
    closeRun(ledgerPath, run.runId);
  }
  console.log('[panel-label] ledger:', JSON.stringify(ledgerStatus({ ledgerPath, runId: run.runId })));
}

function cmdPanelCheck(argv: readonly string[], out: string) {
  const judge = flag(argv, '--judge');
  if (!judge) throw new Error('--judge <provider:model> is required');
  const panelDir = join(out, 'panel', slug(judge));
  const items = readJsonl<PanelItem>(join(panelDir, 'items.jsonl'));
  const metas = readJsonl<BlindPanelMeta>(join(panelDir, 'meta.jsonl'));
  const metaById = new Map(metas.map(m => [m.id, m]));
  const panelOpts = panelOptionsFor(judge);
  const voters: PanelMember[] = panelFor(judge, 'family', panelOpts);

  const votesByVoter = new Map<string, Map<string, { text?: string; label?: string; reason?: string; error?: string }>>();
  for (const v of voters) {
    const vPath = join(panelDir, `votes-${slug(v.model)}.jsonl`);
    if (!existsSync(vPath)) throw new Error(`missing voter file ${vPath}`);
    const map = new Map<string, { text?: string; label?: string; reason?: string; error?: string }>();
    for (const row of readJsonl<{ id: string; text?: string; label?: string; reason?: string; error?: string }>(vPath)) {
      map.set(row.id, row);
    }
    votesByVoter.set(v.model, map);
  }

  const labels: PanelLabel[] = items.map(it => {
    const votes: Vote[] = voters.map(v => {
      const rec = votesByVoter.get(v.model)!.get(it.id);
      if (!rec) return { model: v.model, label: null, error: 'missing vote' };
      const rawText = rec.text ?? (rec.label ? JSON.stringify({ label: rec.label, reason: rec.reason ?? '' }) : '');
      const parsed = parsePanelReply(rawText, LOCOMO_PANEL_TASK.labels);
      if (parsed !== null) return { model: v.model, label: parsed, error: null };
      return { model: v.model, label: null, error: rec.error ?? 'reply breaks the JSON contract' };
    });
    return { id: it.id, label: majority(votes, voters), votes };
  });

  const judgeVerdicts: Record<string, string | null> = Object.fromEntries(metas.map(m => [m.id, m.judge_verdict]));
  const check = panelJudgeCheck({
    judge,
    voters,
    labels,
    verdicts: new Map(metas.map(m => [m.id, m.judge_verdict])),
    classes: LOCOMO_PANEL_TASK.labels,
    minPerClass: 10,
    exclude: 'family',
    panelOptions: panelOpts,
  });

  const perArm: Record<string, { drawn: number; decided: number; cant_tell: number; agree: number; judge_fp: number; judge_fn: number; agreement_rate: number | null; fp_rate: number | null; fn_rate: number | null }> = {};
  for (const arm of ['gbrain-v060806', 'whole-conversation-paste'] as const) {
    const armLabels = labels.filter(l => metaById.get(l.id)!.arm === arm);
    const decided = armLabels.filter(l => l.label !== CANT_TELL);
    let agree = 0, fp = 0, fn = 0, negPanel = 0, posPanel = 0;
    for (const l of decided) {
      const jv = judgeVerdicts[l.id];
      if (l.label === 'no') negPanel++;
      if (l.label === 'yes') posPanel++;
      if (jv === l.label) agree++;
      else if (jv === 'yes' && l.label === 'no') fp++;
      else if (jv === 'no' && l.label === 'yes') fn++;
    }
    perArm[arm] = {
      drawn: armLabels.length,
      decided: decided.length,
      cant_tell: armLabels.length - decided.length,
      agree,
      judge_fp: fp,
      judge_fn: fn,
      agreement_rate: decided.length ? agree / decided.length : null,
      fp_rate: negPanel ? fp / negPanel : null,
      fn_rate: posPanel ? fn / posPanel : null,
    };
  }

  const report = {
    schema: 'e6-locomo-panel-report/v1',
    judge,
    panel_options: panelOpts,
    disclosure: PANEL_DISCLOSURE,
    check,
    per_arm: perArm,
  };
  writeFileSync(join(panelDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

function cmdAnalyze(out: string) {
  const questions = JSON.parse(readFileSync(join(out, 'questions.json'), 'utf8')) as MemoryQuestion[];
  const retrievals = readJsonl<RetrievalRow>(join(out, 'retrievals.ndjson'));
  const retrieveReceipt = existsSync(join(out, 'retrieve-receipt.json'))
    ? JSON.parse(readFileSync(join(out, 'retrieve-receipt.json'), 'utf8'))
    : null;

  const arms: ArmName[] = ['gbrain-v060806', 'whole-conversation-paste'];
  const answerableR = retrievals.filter(r => r.recall_all_5 !== null);
  const retrievalSummary = {
    questions: retrievals.length,
    answerable: answerableR.length,
    recall_all_5: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_all_5!, 0) / answerableR.length : null,
    recall_any_5: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_any_5!, 0) / answerableR.length : null,
    recall_all_10: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_all_10!, 0) / answerableR.length : null,
    recall_any_10: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_any_10!, 0) / answerableR.length : null,
    avg_packed_tokens: retrievals.length ? retrievals.reduce((s, r) => s + r.packed_tokens, 0) / retrievals.length : null,
    retrieve_usd: retrieveReceipt?.ledger_status?.run?.committed_usd ?? null,
  };

  const judgmentsByKey = new Map<string, JudgmentRow>();
  for (const j of ['gemini:gemini-4-neon', 'openai:gpt-6.2-astra']) {
    for (const r of readJsonl<JudgmentRow>(join(out, 'judgments', `${slug(j)}.ndjson`))) {
      judgmentsByKey.set(`${r.arm}|${r.reader}|${r.question_id}`, r);
    }
  }

  const perReader: Record<string, unknown> = {};
  const pooledPairs: PairedItem[] = [];
  let pooledGbrainCorrect = 0, pooledPasteCorrect = 0, pooledN = 0;

  for (const reader of READERS) {
    const judge = judgeForReader(reader);
    const armStats: Record<string, unknown> = {};
    const ansByArm: Record<ArmName, Map<string, AnswerRow>> = {
      'gbrain-v060806': latestBy(readJsonl<AnswerRow>(join(out, 'answers', 'gbrain-v060806', `${slug(reader)}.ndjson`)), r => r.question_id),
      'whole-conversation-paste': latestBy(readJsonl<AnswerRow>(join(out, 'answers', 'whole-conversation-paste', `${slug(reader)}.ndjson`)), r => r.question_id),
    };

    for (const arm of arms) {
      let n = 0, scored = 0, correct = 0, safetyStops = 0, readerErrors = 0, judgeErrors = 0, advTotal = 0, advCorrect = 0, advTrap = 0;
      let totalUsd = 0, inputTok = 0, cacheReadTok = 0, cacheWriteTok = 0, outputTok = 0;
      const byCat: Record<string, { n: number; correct: number; accuracy: number }> = {};

      for (const q of questions) {
        const a = ansByArm[arm].get(q.id);
        const j = judgmentsByKey.get(`${arm}|${reader}|${q.id}`);
        if (!a) continue;
        n++;
        totalUsd += a.usd;
        inputTok += a.usage.input;
        cacheReadTok += a.usage.cache_read;
        cacheWriteTok += a.usage.cache_write;
        outputTok += a.usage.output;
        if (a.safety_stop || a.outcome === 'safety_stop') { safetyStops++; continue; }
        if (a.outcome !== 'scored') { readerErrors++; continue; }
        if (!j || j.outcome !== 'scored' || j.score === null) { judgeErrors++; continue; }
        scored++;
        const ok = j.score >= 0.5 ? 1 : 0;
        correct += ok;
        byCat[q.category] ??= { n: 0, correct: 0, accuracy: 0 };
        byCat[q.category].n++;
        byCat[q.category].correct += ok;
        if (q.category === 'adversarial') {
          advTotal++;
          advCorrect += ok;
          if (j.qa_trap) advTrap++;
        }
      }
      for (const c of Object.values(byCat)) c.accuracy = c.n ? c.correct / c.n : 0;
      const retrieveUsd = arm === 'gbrain-v060806' ? (retrievalSummary.retrieve_usd ?? 0) : 0;
      armStats[arm] = {
        n,
        scored,
        correct,
        accuracy: scored ? correct / scored : null,
        safety_stops: safetyStops,
        reader_errors: readerErrors,
        judge_errors: judgeErrors,
        reader_usd: totalUsd,
        cost_per_correct_reader_usd: correct ? totalUsd / correct : null,
        cost_per_correct_e2e_usd: correct ? (totalUsd + retrieveUsd) / correct : null,
        tokens: { input: inputTok, cache_read: cacheReadTok, cache_write: cacheWriteTok, output: outputTok },
        adversarial: { n: advTotal, correct: advCorrect, accuracy: advTotal ? advCorrect / advTotal : null, qa_trap_count: advTrap, qa_trap_rate: advTotal ? advTrap / advTotal : null },
        by_category: byCat,
      };
    }

    const pairs: PairedItem[] = [];
    let gOnly = 0, pOnly = 0;
    for (const q of questions) {
      const jG = judgmentsByKey.get(`gbrain-v060806|${reader}|${q.id}`);
      const jP = judgmentsByKey.get(`whole-conversation-paste|${reader}|${q.id}`);
      if (jG?.outcome === 'scored' && jG.score !== null && jP?.outcome === 'scored' && jP.score !== null) {
        const a = jP.score >= 0.5 ? 1 : 0;
        const b = jG.score >= 0.5 ? 1 : 0;
        pairs.push({ id: q.id, cluster: q.conversation, a, b });
        pooledPairs.push({ id: `${reader}|${q.id}`, cluster: q.conversation, a, b });
        pooledPasteCorrect += a;
        pooledGbrainCorrect += b;
        pooledN++;
        if (b === 1 && a === 0) gOnly++;
        if (b === 0 && a === 1) pOnly++;
      }
    }
    const delta = pairs.length ? clusteredPairedDelta(pairs, { draws: 10_000, seed: 20261205 }) : null;
    perReader[reader] = {
      judge,
      arms: armStats,
      paired_gbrain_minus_paste: delta
        ? {
            n_pairs: delta.n_pairs,
            n_clusters: delta.n_clusters,
            paste_acc: delta.mean_a,
            gbrain_acc: delta.mean_b,
            delta: delta.delta,
            ci95: delta.ci95,
            p_two_sided_sign_flip: delta.p_two_sided,
            p_method: delta.p_method,
            gbrain_only: gOnly,
            paste_only: pOnly,
            mcnemar_exact_p: exactMcNemar(gOnly, pOnly),
          }
        : null,
    };
  }

  const pooledDelta = pooledPairs.length ? clusteredPairedDelta(pooledPairs, { draws: 10_000, seed: 20261205 }) : null;
  const panelReports: Record<string, unknown> = {};
  for (const j of ['gemini:gemini-4-neon', 'openai:gpt-6.2-astra']) {
    const p = join(out, 'panel', slug(j), 'report.json');
    if (existsSync(p)) panelReports[j] = JSON.parse(readFileSync(p, 'utf8'));
  }

  const analysis = {
    schema: 'e6-locomo-analysis/v1',
    gbrain_commit: retrieveReceipt?.gbrain_commit ?? TARGET_GBRAIN_COMMIT,
    gbrain_version: retrieveReceipt?.gbrain_version ?? TARGET_GBRAIN_VERSION,
    retrieval: retrievalSummary,
    per_reader: perReader,
    pooled_4_readers: pooledDelta
      ? {
          n_pairs: pooledN,
          n_clusters: pooledDelta.n_clusters,
          paste_acc: pooledPasteCorrect / pooledN,
          gbrain_acc: pooledGbrainCorrect / pooledN,
          delta: pooledDelta.delta,
          ci95: pooledDelta.ci95,
          p_two_sided_sign_flip: pooledDelta.p_two_sided,
        }
      : null,
    panel_reports: panelReports,
  };
  writeFileSync(join(out, 'analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
  console.log(JSON.stringify(analysis, null, 2));
}

export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const out = resolve(flag(argv, '--out') ?? '.');
  if (cmd === 'prepare') return cmdPrepare(out, Number(flag(argv, '--pilot-count') ?? 10));
  if (cmd === 'retrieve') return cmdRetrieve(argv, out);
  if (cmd === 'answer') return cmdAnswer(argv, out);
  if (cmd === 'judge') return cmdJudge(argv, out);
  if (cmd === 'panel-export') return cmdPanelExport(argv, out);
  if (cmd === 'panel-label') return cmdPanelLabel(argv, out);
  if (cmd === 'panel-check') return cmdPanelCheck(argv, out);
  if (cmd === 'analyze') return cmdAnalyze(out);
  throw new Error(`unknown command ${cmd ?? '(none)'}; expected prepare|retrieve|answer|judge|panel-export|panel-label|panel-check|analyze`);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

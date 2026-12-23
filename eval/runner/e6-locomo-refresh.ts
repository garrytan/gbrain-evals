import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  BudgetRun,
  chatPrice,
  PARTICLE_PRICE_BEFORE_2026_12_23,
  closeRun,
  installPaidRequestGuard,
  ledgerPaths,
  ledgerStatus,
  startPaidRun,
  usageCost,
  type RequestPrice,
} from './budget-ledger.ts';
import {
  PLANTED_FAULTS,
  assertFleetPreflight,
  runKeylessSelftest,
  type FleetPreflightResult,
  type KeylessSelftestReport,
  type NonProbedProviderKeyEnv,
  type PlantedFault,
  type PreflightKeyEnv,
  type SelftestProbes,
} from './fleet-preflight.ts';
import { importGbrain, productIdentityFor, resolveGbrainUnderTest } from './gbrain-under-test.ts';
import { attestPreregistration } from './prereg.ts';
import { loadCorpus, type Conversation, type Corpus, type MemoryQuestion, type Session } from './memory-qa/corpus.ts';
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
  familyOf,
  majority,
  panelFor,
  panelJudgeCheck,
  panelPrompt,
  parsePanelReply,
  type PanelForOptions,
  type PanelItem,
  type PanelLabel,
  type PanelMember,
  type PanelTask,
  type Vote,
} from './stats/panel.ts';
import { route } from './stats/panel-run.ts';
import { compatMayHaveBilled } from './providers/openai-compatible.ts';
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
  APPROX_COUNTER,
  packContext,
  packNative,
  readerCounter,
  renderHistoryByEventTime,
  strictSources,
  validateSources,
  type PackCounter,
} from './systems/render-v2.ts';
import type { Item } from './systems/types.ts';
import { Sanitizer, eventTimeOf, type IngestStep } from './systems/sanitize.ts';
import { usageSourceOf } from './usage-receipt.ts';

export const TARGET_GBRAIN_COMMIT = '754180980e9f52ea57515e923d8985d6f5aa9bf4';
export const TARGET_GBRAIN_VERSION = '0.60.806.0';
export const EXPECTED_LOCOMO_SHA256 = '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4';
export const GBRAIN_BUDGET_TOKENS = 8000;
export const GBRAIN_BALANCED_BUDGET_TOKENS = 12_000;
export const PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-05-readme-refresh-v060806-preregistration.md';

export const READERS = [
  'anthropic:claude-opus-5-5',
  'particle:particle-1',
  'openai:gpt-6.2-sol',
  'gemini:gemini-4-neon',
] as const;

export type ReaderModel = (typeof READERS)[number];
export type GbrainArmName = 'gbrain-v060806' | 'gbrain-v060829-date-repack' | 'gbrain_5k' | 'gbrain_12k';
export type ArmName = GbrainArmName | 'whole-conversation-paste';
export type BudgetUnit = 'max-reader-calibrated' | 'chars-per-4-approx' | 'unbounded';

export interface GbrainArmSpec {
  arm: GbrainArmName;
  budgetTokens: number;
  budgetUnit: Exclude<BudgetUnit, 'unbounded'>;
  contextsFile: string;
}

export const JUDGE_FOR_READER: Readonly<Record<string, string>> = Object.freeze({
  'anthropic:claude-opus-5-5': 'gemini:gemini-4-neon',
  'openai:gpt-6.2-sol': 'gemini:gemini-4-neon',
  'particle:particle-1': 'gemini:gemini-4-neon',
  'gemini:gemini-4-neon': 'openai:gpt-6.2-astra',
});

export const LEGACY_CAMPAIGN_ID = 'readme-refresh-v060806-locomo' as const;
export const DATE_REPACK_CAMPAIGN_ID = '2026-12-09-locomo10-date-repack-v060829' as const;
export const DATE_REPACK_GBRAIN_COMMIT = '165907e964c651b8693c64ce50a370f2cc0b7d4b';
export const DATE_REPACK_GBRAIN_VERSION = '0.60.829.0';
export const DATE_REPACK_GBRAIN_PACKAGE_SHA256 = 'e37b024c67a1481ed55f6fc77030cf72cdcf7c960fc433d83d92a43ea64fc4ed';
export const DATE_REPACK_PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-09-locomo10-date-repack-v060829-preregistration.md';

export const DATE_REPACK_READERS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

export const DATE_REPACK_JUDGE_FOR_READER: Readonly<Record<string, string>> = Object.freeze({
  'anthropic:claude-opus-5-5': 'openai:gpt-6.2-astra',
  'gemini:gemini-4-neon': 'openai:gpt-6.2-astra',
  'particle:particle-1': 'openai:gpt-6.2-astra',
});

export const DATE_REPACK_BACKUP_PANEL: readonly PanelMember[] = Object.freeze([
  { model: 'xai:grok-4.7', family: 'xai' },
  { model: 'meta:muse-spark-1.3', family: 'meta' },
]);

export const STEP_A_CAMPAIGN_ID = '2026-12-11-locomo10-step-a-v060835' as const;
export const STEP_A_GBRAIN_COMMIT = '02007baa33ad2ed542b5d56674c1aa21410ab1ed';
export const STEP_A_GBRAIN_VERSION = '0.60.835.0';
export const STEP_A_GBRAIN_PACKAGE_SHA256 = '7826efbb16a737f4fe6aae8b7c62da8a6bfa5a49d526c4e394817e6fd92f1cff';
export const STEP_A_PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-11-locomo10-step-a-v060835-preregistration.md';

export type CampaignId = typeof LEGACY_CAMPAIGN_ID | typeof DATE_REPACK_CAMPAIGN_ID | typeof STEP_A_CAMPAIGN_ID;

export interface CampaignConfig {
  id: CampaignId;
  preregistration: string;
  gbrainCommit: string;
  gbrainVersion: string;
  gbrainPackageSha256?: string;
  gbrainArm: GbrainArmName;
  gbrainArms: readonly GbrainArmSpec[];
  sanitizerScope: string;
  dateRepackRequired: boolean;
  requireExplicitGbrainFlag: boolean;
  requireFreshOutDirOnPrepare: boolean;
  attestPreregistrationOnPaid: boolean;
  requireLaunchGatesBeforeCounted: boolean;
  requireJudgmentAnswerDigest: boolean;
  exactPilotCount?: number;
  exactPanelDraws?: number;
  lockDefaultSeed: boolean;
  readers: readonly string[];
  judgeForReader: Readonly<Record<string, string>>;
  panelBackupVoters?: readonly PanelMember[];
  defaultSeed: number;
  requiredProbeKeys: readonly PreflightKeyEnv[];
  requiredNonProbedKeys: readonly NonProbedProviderKeyEnv[];
}

export const CAMPAIGNS: Readonly<Record<CampaignId, CampaignConfig>> = Object.freeze({
  [LEGACY_CAMPAIGN_ID]: Object.freeze({
    id: LEGACY_CAMPAIGN_ID,
    preregistration: PREREGISTRATION_PATH,
    gbrainCommit: TARGET_GBRAIN_COMMIT,
    gbrainVersion: TARGET_GBRAIN_VERSION,
    gbrainArm: 'gbrain-v060806',
    gbrainArms: Object.freeze([
      Object.freeze({
        arm: 'gbrain-v060806',
        budgetTokens: GBRAIN_BUDGET_TOKENS,
        budgetUnit: 'max-reader-calibrated',
        contextsFile: 'gbrain-contexts.ndjson',
      }),
    ]),
    sanitizerScope: 'e6-locomo-v060806',
    dateRepackRequired: false,
    requireExplicitGbrainFlag: true,
    requireFreshOutDirOnPrepare: false,
    attestPreregistrationOnPaid: false,
    requireLaunchGatesBeforeCounted: false,
    requireJudgmentAnswerDigest: false,
    lockDefaultSeed: false,
    readers: READERS,
    judgeForReader: JUDGE_FOR_READER,
    defaultSeed: 20261205,
    requiredProbeKeys: ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'] as const,
    requiredNonProbedKeys: ['PARTICLE_API_KEY', 'VOYAGE_API_KEY'] as const,
  }),
  [DATE_REPACK_CAMPAIGN_ID]: Object.freeze({
    id: DATE_REPACK_CAMPAIGN_ID,
    preregistration: DATE_REPACK_PREREGISTRATION_PATH,
    gbrainCommit: DATE_REPACK_GBRAIN_COMMIT,
    gbrainVersion: DATE_REPACK_GBRAIN_VERSION,
    gbrainPackageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256,
    gbrainArm: 'gbrain-v060829-date-repack',
    gbrainArms: Object.freeze([
      Object.freeze({
        arm: 'gbrain-v060829-date-repack',
        budgetTokens: GBRAIN_BUDGET_TOKENS,
        budgetUnit: 'max-reader-calibrated',
        contextsFile: 'gbrain-contexts.ndjson',
      }),
    ]),
    sanitizerScope: 'e6-locomo-v060829-date-repack',
    dateRepackRequired: true,
    requireExplicitGbrainFlag: false,
    requireFreshOutDirOnPrepare: true,
    attestPreregistrationOnPaid: true,
    requireLaunchGatesBeforeCounted: true,
    requireJudgmentAnswerDigest: false,
    exactPilotCount: 10,
    exactPanelDraws: 120,
    lockDefaultSeed: true,
    readers: DATE_REPACK_READERS,
    judgeForReader: DATE_REPACK_JUDGE_FOR_READER,
    panelBackupVoters: DATE_REPACK_BACKUP_PANEL,
    defaultSeed: 20261209,
    requiredProbeKeys: ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'] as const,
    requiredNonProbedKeys: ['PARTICLE_API_KEY', 'VOYAGE_API_KEY'] as const,
  }),
  [STEP_A_CAMPAIGN_ID]: Object.freeze({
    id: STEP_A_CAMPAIGN_ID,
    preregistration: STEP_A_PREREGISTRATION_PATH,
    gbrainCommit: STEP_A_GBRAIN_COMMIT,
    gbrainVersion: STEP_A_GBRAIN_VERSION,
    gbrainPackageSha256: STEP_A_GBRAIN_PACKAGE_SHA256,
    gbrainArm: 'gbrain_5k',
    gbrainArms: Object.freeze([
      Object.freeze({
        arm: 'gbrain_5k',
        budgetTokens: GBRAIN_BUDGET_TOKENS,
        budgetUnit: 'max-reader-calibrated',
        contextsFile: 'gbrain-5k-contexts.ndjson',
      }),
      Object.freeze({
        arm: 'gbrain_12k',
        budgetTokens: GBRAIN_BALANCED_BUDGET_TOKENS,
        budgetUnit: 'chars-per-4-approx',
        contextsFile: 'gbrain-12k-contexts.ndjson',
      }),
    ]),
    sanitizerScope: 'e6-locomo-v060835-step-a',
    dateRepackRequired: true,
    requireExplicitGbrainFlag: false,
    requireFreshOutDirOnPrepare: true,
    attestPreregistrationOnPaid: true,
    requireLaunchGatesBeforeCounted: true,
    requireJudgmentAnswerDigest: true,
    exactPilotCount: 10,
    exactPanelDraws: 120,
    lockDefaultSeed: true,
    readers: DATE_REPACK_READERS,
    judgeForReader: DATE_REPACK_JUDGE_FOR_READER,
    panelBackupVoters: DATE_REPACK_BACKUP_PANEL,
    defaultSeed: 20261211,
    requiredProbeKeys: ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'] as const,
    requiredNonProbedKeys: ['PARTICLE_API_KEY', 'VOYAGE_API_KEY'] as const,
  }),
});

export function campaignArms(campaign: CampaignConfig): ArmName[] {
  return [...campaign.gbrainArms.map(a => a.arm), 'whole-conversation-paste'];
}

export function gbrainArmSpecFor(campaign: CampaignConfig, arm: ArmName): GbrainArmSpec | undefined {
  return campaign.gbrainArms.find(a => a.arm === arm);
}

export function resolveArmSelection(raw: string | undefined, campaign: CampaignConfig): ArmName[] {
  const allowed = campaignArms(campaign);
  if (!raw || raw === 'both' || raw === 'all') return allowed;
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error(`--arm requires at least one arm for campaign ${campaign.id} (expected: ${allowed.join(', ')})`);
  const out: ArmName[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const normalized = (part === 'paste' ? 'whole-conversation-paste' : part) as ArmName;
    if (!allowed.includes(normalized)) {
      throw new Error(`invalid --arm ${part} for campaign ${campaign.id} (expected: ${allowed.join(', ')}, paste, both, or all)`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function resolveCampaign(raw?: string | null): CampaignConfig {
  if (!raw) return CAMPAIGNS[LEGACY_CAMPAIGN_ID];
  if (raw === LEGACY_CAMPAIGN_ID || raw === DATE_REPACK_CAMPAIGN_ID || raw === STEP_A_CAMPAIGN_ID) return CAMPAIGNS[raw];
  throw new Error(
    `unknown --campaign ${JSON.stringify(raw)}; expected ${LEGACY_CAMPAIGN_ID}, ${DATE_REPACK_CAMPAIGN_ID}, or ${STEP_A_CAMPAIGN_ID}`,
  );
}

export function requiredJudgesForCampaign(campaign: CampaignConfig = CAMPAIGNS[LEGACY_CAMPAIGN_ID]): string[] {
  return [...new Set(campaign.readers.map(r => judgeForReader(r, campaign)))];
}

function attestCampaignPreregistration(campaign: CampaignConfig): void {
  if (!campaign.attestPreregistrationOnPaid) return;
  attestPreregistration(campaign.preregistration, undefined, undefined, {
    observedJudges: requiredJudgesForCampaign(campaign),
    entryId: campaign.id,
    requireDeclaredJudges: true,
  });
}

export function judgeGroupsForCampaign(
  campaign: CampaignConfig = CAMPAIGNS[LEGACY_CAMPAIGN_ID],
): Array<{ judge: string; readers: string[] }> {
  const byJudge = new Map<string, string[]>();
  for (const r of campaign.readers) {
    const j = judgeForReader(r, campaign);
    byJudge.set(j, [...(byJudge.get(j) ?? []), r]);
  }
  return [...byJudge.entries()].map(([judge, readers]) => ({ judge, readers }));
}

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

export interface DeliveredPackMetrics {
  budget_tokens: number | null;
  budget_unit: BudgetUnit;
  packed_tokens: number;
  approx_context_tokens: number;
  approx_prompt_tokens: number;
  reader_context_tokens: Record<string, number>;
  reader_prompt_tokens: Record<string, number>;
  packed_sources: number;
  items_offered?: number;
  items_packed?: number;
  items_cut?: number;
  items_dropped?: number;
  sources_offered?: number;
  sources_dropped_or_cut?: number;
  context_sha256: string;
}

export interface TokenDistribution {
  n: number;
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
}

export interface ArmDeliveredTokenStats {
  arm: ArmName;
  configured_budget_tokens: number | null;
  configured_budget_unit: BudgetUnit;
  questions: number;
  delivered_context_tokens_approx: TokenDistribution | null;
  delivered_prompt_tokens_approx: TokenDistribution | null;
  delivered_context_tokens_by_reader: Record<string, TokenDistribution | null>;
  delivered_prompt_tokens_by_reader: Record<string, TokenDistribution | null>;
  packed_sources: TokenDistribution | null;
  items_dropped_total: number;
  sources_dropped_or_cut_total: number;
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
  embedding_deferred_pages?: number;
  recall_all_5: number | null;
  recall_any_5: number | null;
  recall_all_10: number | null;
  recall_any_10: number | null;
  packed_tokens: number;
  packed_sources: number;
  context_sha256: string;
  date_repack?: boolean;
  arm_packs?: Record<string, DeliveredPackMetrics>;
}

export interface ContextRow {
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  tokens: number;
  budget_tokens?: number | null;
  budget_unit?: BudgetUnit;
  approx_context_tokens?: number;
  approx_prompt_tokens?: number;
  reader_context_tokens?: Record<string, number>;
  reader_prompt_tokens?: Record<string, number>;
  packed_sources?: number;
  items_offered?: number;
  items_packed?: number;
  items_cut?: number;
  items_dropped?: number;
  sources_offered?: number;
  sources_dropped_or_cut?: number;
  context_sha256: string;
  prompt: string;
  date_repack?: boolean;
}

export interface AnswerRow {
  question_id: string;
  conversation: string;
  category: string;
  arm: ArmName;
  reader: string;
  outcome: 'scored' | 'safety_stop' | 'does_not_fit' | 'reader_error' | 'budget_not_run' | 'may_have_billed';
  safety_stop: boolean;
  text: string;
  finish: string | null;
  response_model: string | null;
  usage: NormalizedUsage;
  usd: number;
  latency_ms: number;
  context_sha256: string;
  delivered_prompt_tokens?: number | null;
  sent?: {
    effort_sent: string | null;
    effort_effective: string | null;
    output_limit: number | null;
    sampling?: string;
  };
  response_meta?: {
    weight_version?: string | null;
    service_tier?: string | null;
    system_fingerprint?: string | null;
    truncated?: boolean | null;
    raw?: Record<string, unknown> | null;
  };
  cached?: boolean;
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
  answer_sha256?: string | null;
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
  item_sha256?: string;
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function judgedAnswerDigest(ans: Pick<AnswerRow, 'text'> & Partial<Pick<AnswerRow, 'context_sha256'>>): string {
  return sha256(JSON.stringify({ context_sha256: ans.context_sha256 ?? null, text: ans.text }));
}

export type ParticleProvenanceKind =
  | 'full_string_weight_version'
  | 'full_null_weight_version'
  | 'safety_stop_sent_only'
  | 'missing';

export function hasParticleRequestProvenance(ans: Pick<AnswerRow, 'sent'>): boolean {
  const limit = ans.sent?.output_limit;
  const effort = ans.sent?.effort_effective;
  return (
    typeof limit === 'number' &&
    Number.isFinite(limit) &&
    limit > 0 &&
    typeof effort === 'string' &&
    effort.trim().length > 0
  );
}

export function hasParticleResponseMetaProvenance(ans: Pick<AnswerRow, 'response_meta'>): boolean {
  const meta = ans.response_meta;
  if (!meta || typeof meta !== 'object' || !Object.prototype.hasOwnProperty.call(meta, 'weight_version')) {
    return false;
  }
  const wv = meta.weight_version;
  return wv === null || (typeof wv === 'string' && wv.trim().length > 0);
}

export function classifyParticleProvenance(
  ans: Pick<AnswerRow, 'sent' | 'response_meta'> & Partial<Pick<AnswerRow, 'finish'>>,
  opts: { isSafetyStop?: boolean } = {},
): ParticleProvenanceKind {
  if (!hasParticleRequestProvenance(ans)) return 'missing';
  if (hasParticleResponseMetaProvenance(ans)) {
    return typeof ans.response_meta!.weight_version === 'string'
      ? 'full_string_weight_version'
      : 'full_null_weight_version';
  }
  if (opts.isSafetyStop && (ans.finish === null || ans.finish === undefined) && ans.response_meta === undefined) {
    return 'safety_stop_sent_only';
  }
  return 'missing';
}

export function hasRequiredParticleProvenance(
  ans: Pick<AnswerRow, 'sent' | 'response_meta'> & Partial<Pick<AnswerRow, 'finish'>>,
  opts: { isSafetyStop?: boolean } = {},
): boolean {
  return classifyParticleProvenance(ans, opts) !== 'missing';
}

export function retrieveOutDirSha256(outDir: string): string {
  const resolved = resolve(outDir);
  try {
    return sha256(realpathSync(resolved));
  } catch {
    return sha256(resolved);
  }
}

export function retrieveOutDirTag(outDir: string): string {
  return retrieveOutDirSha256(outDir).slice(0, 12);
}

export function isRetrievalQuestionPending(
  campaign: CampaignConfig,
  qid: string,
  existingRByQ: ReadonlyMap<string, Pick<RetrievalRow, 'question_id' | 'arm_packs'>>,
  existingCByArmByQ: ReadonlyMap<GbrainArmName, ReadonlyMap<string, Pick<ContextRow, 'question_id' | 'context_sha256'>>>,
): boolean {
  const r = existingRByQ.get(qid);
  if (!r) return true;
  const requireArmPackSha = campaign.gbrainArms.length > 1;
  for (const spec of campaign.gbrainArms) {
    const c = existingCByArmByQ.get(spec.arm)?.get(qid);
    if (!c) return true;
    const expectedSha = r.arm_packs?.[spec.arm]?.context_sha256;
    if (requireArmPackSha && (typeof expectedSha !== 'string' || !expectedSha.trim())) return true;
    if (expectedSha && c.context_sha256 !== expectedSha) return true;
  }
  return false;
}

export function assertConsistentArmContexts(
  campaign: CampaignConfig,
  questions: readonly Pick<MemoryQuestion, 'id'>[],
  retrievalsByQ: ReadonlyMap<string, Pick<RetrievalRow, 'question_id' | 'arm_packs'>>,
  contextsByArm: ReadonlyMap<GbrainArmName, ReadonlyMap<string, Pick<ContextRow, 'question_id' | 'context_sha256'>>>,
): void {
  const requireArmPackSha = campaign.gbrainArms.length > 1;
  for (const q of questions) {
    const r = retrievalsByQ.get(q.id);
    if (!r) {
      throw new Error(`gbrain retrieval consistency check failed: missing retrieval row for ${q.id}`);
    }
    for (const spec of campaign.gbrainArms) {
      const c = contextsByArm.get(spec.arm)?.get(q.id);
      if (!c) {
        throw new Error(`gbrain retrieval consistency check failed: missing ${spec.arm} context row for ${q.id}`);
      }
      const expectedSha = r.arm_packs?.[spec.arm]?.context_sha256;
      if (requireArmPackSha && (typeof expectedSha !== 'string' || !expectedSha.trim())) {
        throw new Error(
          `gbrain retrieval consistency check failed: missing arm_packs.${spec.arm}.context_sha256 in retrievals.ndjson for ${q.id}`,
        );
      }
      if (expectedSha && c.context_sha256 !== expectedSha) {
        throw new Error(
          `gbrain retrieval consistency check failed: ${spec.arm} context_sha256 mismatch for ${q.id} (expected ${expectedSha} from retrievals.ndjson, got ${c.context_sha256}; mixed-retrieval resume refused)`,
        );
      }
    }
  }
}

export function summarizeTokenDistribution(values: readonly number[]): TokenDistribution | null {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) return null;
  const mean = clean.reduce((s, v) => s + v, 0) / n;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? clean[mid]! : (clean[mid - 1]! + clean[mid]!) / 2;
  const p95 = clean[Math.min(n - 1, Math.ceil(0.95 * n) - 1)]!;
  return {
    n,
    mean: Math.round(mean * 10) / 10,
    median: Math.round(median * 10) / 10,
    p95: Math.round(p95 * 10) / 10,
    min: clean[0]!,
    max: clean[n - 1]!,
  };
}

export function packGbrainArmContext(
  spec: GbrainArmSpec,
  q: MemoryQuestion,
  items: readonly Item[],
  opts: {
    sessionOf: (src: string) => Session | undefined;
    fallbackDate: string;
    readerCounter: PackCounter;
    dateRepack: boolean;
  },
): {
  contextRow: ContextRow;
  metrics: DeliveredPackMetrics;
} {
  const packCounter = spec.budgetUnit === 'chars-per-4-approx' ? APPROX_COUNTER : opts.readerCounter;
  const pack = packContext('native', q, items, {
    budgetTokens: spec.budgetTokens,
    sessionOf: opts.sessionOf,
    fallbackDate: opts.fallbackDate,
    counter: packCounter,
  });
  let approxContextTokens: number;
  let readerContextTokens: Record<string, number>;
  if (spec.budgetUnit === 'chars-per-4-approx') {
    approxContextTokens = pack.tokens;
    const rawNative = packNative(items, spec.budgetTokens, null, APPROX_COUNTER);
    const evidenceText = rawNative.lines.join('\n');
    readerContextTokens = opts.readerCounter.perReader(opts.readerCounter.measure(evidenceText));
  } else {
    readerContextTokens = { ...pack.reader_tokens };
    approxContextTokens = pack.packing_loss
      ? Math.ceil(pack.packing_loss.chars_delivered / 4)
      : (APPROX_COUNTER.perReader(APPROX_COUNTER.measure(pack.prompt))['*'] ?? pack.tokens);
  }
  const approxPromptTokens = APPROX_COUNTER.perReader(APPROX_COUNTER.measure(pack.prompt))['*'] ?? approxContextTokens;
  const readerPromptTokens = opts.readerCounter.perReader(opts.readerCounter.measure(pack.prompt));
  const loss = pack.packing_loss;
  const metrics: DeliveredPackMetrics = {
    budget_tokens: spec.budgetTokens,
    budget_unit: spec.budgetUnit,
    packed_tokens: pack.tokens,
    approx_context_tokens: approxContextTokens,
    approx_prompt_tokens: approxPromptTokens,
    reader_context_tokens: readerContextTokens,
    reader_prompt_tokens: readerPromptTokens,
    packed_sources: pack.source_ids.length,
    ...(loss
      ? {
          items_offered: loss.items_offered,
          items_packed: loss.items_whole + loss.items_cut,
          items_cut: loss.items_cut,
          items_dropped: loss.items_dropped,
          sources_offered: loss.sources_offered,
          sources_dropped_or_cut: loss.sources_dropped_or_cut,
        }
      : {}),
    context_sha256: pack.context_sha256,
  };
  const contextRow: ContextRow = {
    question_id: q.id,
    conversation: q.conversation,
    category: q.category,
    arm: spec.arm,
    tokens: pack.tokens,
    budget_tokens: spec.budgetTokens,
    budget_unit: spec.budgetUnit,
    approx_context_tokens: approxContextTokens,
    approx_prompt_tokens: approxPromptTokens,
    reader_context_tokens: readerContextTokens,
    reader_prompt_tokens: readerPromptTokens,
    packed_sources: pack.source_ids.length,
    ...(loss
      ? {
          items_offered: loss.items_offered,
          items_packed: loss.items_whole + loss.items_cut,
          items_cut: loss.items_cut,
          items_dropped: loss.items_dropped,
          sources_offered: loss.sources_offered,
          sources_dropped_or_cut: loss.sources_dropped_or_cut,
        }
      : {}),
    context_sha256: pack.context_sha256,
    prompt: pack.prompt,
    ...(opts.dateRepack ? { date_repack: true } : {}),
  };
  return { contextRow, metrics };
}

export function summarizeArmContexts(
  arm: ArmName,
  budgetTokens: number | null,
  budgetUnit: BudgetUnit,
  rows: readonly ContextRow[],
  readers: readonly string[],
): ArmDeliveredTokenStats {
  const approxCtx = rows.map(r => r.approx_context_tokens).filter((v): v is number => typeof v === 'number');
  const approxPrompt = rows.map(r => r.approx_prompt_tokens ?? r.tokens).filter((v): v is number => typeof v === 'number');
  const sources = rows.map(r => r.packed_sources).filter((v): v is number => typeof v === 'number');
  const byReaderCtx: Record<string, TokenDistribution | null> = {};
  const byReaderPrompt: Record<string, TokenDistribution | null> = {};
  for (const r of readers) {
    byReaderCtx[r] = summarizeTokenDistribution(
      rows.map(row => row.reader_context_tokens?.[r]).filter((v): v is number => typeof v === 'number'),
    );
    byReaderPrompt[r] = summarizeTokenDistribution(
      rows.map(row => row.reader_prompt_tokens?.[r]).filter((v): v is number => typeof v === 'number'),
    );
  }
  return {
    arm,
    configured_budget_tokens: budgetTokens,
    configured_budget_unit: budgetUnit,
    questions: rows.length,
    delivered_context_tokens_approx: summarizeTokenDistribution(approxCtx),
    delivered_prompt_tokens_approx: summarizeTokenDistribution(approxPrompt),
    delivered_context_tokens_by_reader: byReaderCtx,
    delivered_prompt_tokens_by_reader: byReaderPrompt,
    packed_sources: summarizeTokenDistribution(sources),
    items_dropped_total: rows.reduce((s, r) => s + (r.items_dropped ?? 0), 0),
    sources_dropped_or_cut_total: rows.reduce((s, r) => s + (r.sources_dropped_or_cut ?? 0), 0),
  };
}

const SAFETY_FINISH_RE = /^(content_filter|refusal|safety|recitation|prohibited_content|blocklist|spii)$/i;
const SAFETY_TEXT_RE = /content[_ ]filter|safety[_ ]filter|cyber_policy|usage[_ ]policy|prohibited_content|blocked by safety|policy violation/i;

export function isSafetyStop(finish: string | null | undefined, error?: string | null): boolean {
  if (finish && SAFETY_FINISH_RE.test(finish.trim())) return true;
  if (error && SAFETY_TEXT_RE.test(error)) return true;
  return false;
}

/** List-price cost of an answer; particle-1's at the price its published rows were bought at. */
export function priceFromUsage(model: string, u: NormalizedUsage): number {
  const p = model === 'particle:particle-1' ? PARTICLE_PRICE_BEFORE_2026_12_23 : chatPrice(model);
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

export function assertGbrainTarget(
  commit: string | null | undefined,
  version: string | null | undefined,
  campaign: CampaignConfig = CAMPAIGNS[LEGACY_CAMPAIGN_ID],
  packageSha256?: string | null,
): void {
  if (commit !== campaign.gbrainCommit) {
    throw new Error(`gbrain commit mismatch: expected ${campaign.gbrainCommit}, got ${commit ?? 'null'}`);
  }
  if (version !== campaign.gbrainVersion) {
    throw new Error(`gbrain version mismatch: expected ${campaign.gbrainVersion}, got ${version ?? 'null'}`);
  }
  if (campaign.gbrainPackageSha256 && packageSha256 !== undefined && packageSha256 !== campaign.gbrainPackageSha256) {
    throw new Error(
      `gbrain package_sha256 mismatch: expected ${campaign.gbrainPackageSha256}, got ${packageSha256 ?? 'null'} (refresh node_modules or pass --gbrain <checkout>@${campaign.gbrainCommit})`,
    );
  }
}

export function judgeForReader(reader: string, campaign: CampaignConfig = CAMPAIGNS[LEGACY_CAMPAIGN_ID]): string {
  const judge = campaign.judgeForReader[reader];
  if (!judge) throw new Error(`no preregistered judge for reader ${reader} in campaign ${campaign.id}`);
  const famProblem = crossFamilyJudgeProblem(reader, judge);
  if (famProblem) throw new Error(famProblem);
  const suspR = suspendedCallProblem(reader);
  if (suspR) throw new Error(`reader ${reader}: ${suspR}`);
  const suspJ = suspendedCallProblem(judge);
  if (suspJ) throw new Error(`judge ${judge}: ${suspJ}`);
  if (judge.startsWith('particle:')) throw new Error(`${judge}: particle-1 never judges`);
  return judge;
}

export function panelOptionsFor(
  judge: string,
  campaign: CampaignConfig = CAMPAIGNS[LEGACY_CAMPAIGN_ID],
): PanelForOptions {
  if (judge === 'openai:gpt-6.2-astra') {
    return campaign.panelBackupVoters
      ? { minFamilies: 3, excludeFamilies: ['google'], backupVoters: campaign.panelBackupVoters }
      : { minFamilies: 3, excludeFamilies: ['google'] };
  }
  return campaign.panelBackupVoters
    ? { minFamilies: 3, backupVoters: campaign.panelBackupVoters }
    : { minFamilies: 3 };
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
  ans: (Pick<AnswerRow, 'outcome'> & Partial<Pick<AnswerRow, 'text' | 'context_sha256'>>) | undefined,
  prev: (Pick<JudgmentRow, 'outcome'> & Partial<Pick<JudgmentRow, 'answer_sha256'>>) | undefined,
  opts?: { requireDigest?: boolean },
): boolean {
  if (!ans) return false;
  if (!prev) return true;
  if (prev.outcome === 'scored') {
    if (ans.outcome !== 'scored') return true;
    if (typeof ans.text === 'string') {
      if (prev.answer_sha256 === undefined) return Boolean(opts?.requireDigest);
      const expected = judgedAnswerDigest({ text: ans.text, context_sha256: ans.context_sha256 });
      return prev.answer_sha256 !== expected;
    }
    return false;
  }
  if (prev.outcome === 'skipped_non_scored' && ans.outcome !== 'scored') return false;
  return true;
}

export function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) {
    if (!Number.isSafeInteger(fallback) || fallback < 1) {
      throw new Error(`invalid default for ${name}: ${fallback}`);
    }
    return fallback;
  }
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive safe integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

export interface PaidAuth {
  keylessUpstream: string | null;
  paidWindow: string | null;
  budgetUsd: number;
  programCapUsd: number;
}

const VALID_WINDOW_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function parsePaidAuth(
  argv: readonly string[],
  cmd: string,
  opts: { allowKeylessUpstream?: boolean } = {},
): PaidAuth {
  const hasKeylessFlag = argv.includes('--keyless-upstream') || argv.some(a => a.startsWith('--keyless-upstream='));
  const keylessUpstream = flag(argv, '--keyless-upstream') ?? null;
  if (hasKeylessFlag && (!keylessUpstream || keylessUpstream.startsWith('--'))) {
    throw new Error(`${cmd}: --keyless-upstream requires a loopback URL (refusing to fall back to paid providers)`);
  }
  const paidWindow = flag(argv, '--paid-window') ?? null;
  if (keylessUpstream !== null) {
    if (!opts.allowKeylessUpstream) {
      throw new Error(`${cmd} does not support --keyless-upstream; refusing to ignore rehearsal flag and contact real providers`);
    }
    if (paidWindow !== null) {
      throw new Error(`${cmd}: --keyless-upstream cannot be combined with --paid-window`);
    }
    let parsed: URL;
    try { parsed = new URL(keylessUpstream); } catch { throw new Error(`invalid --keyless-upstream URL: ${keylessUpstream}`); }
    if (parsed.protocol !== 'http:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '::1')) {
      throw new Error(`--keyless-upstream must target loopback http://127.0.0.1|localhost, got ${keylessUpstream}`);
    }
    return { keylessUpstream: keylessUpstream.replace(/\/+$/, ''), paidWindow: null, budgetUsd: 0, programCapUsd: 0 };
  }
  if (!paidWindow || !VALID_WINDOW_RE.test(paidWindow)) {
    throw new Error(`${cmd} requires explicit --paid-window <unit> authorization before contacting paid providers`);
  }
  const budgetRaw = flag(argv, '--budget-usd');
  const capRaw = flag(argv, '--program-cap-usd');
  if (budgetRaw === undefined || capRaw === undefined) {
    throw new Error(`${cmd} requires explicit --budget-usd <usd> and --program-cap-usd <usd> (no implicit spend defaults)`);
  }
  const budgetUsd = Number(budgetRaw);
  const programCapUsd = Number(capRaw);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    throw new Error(`--budget-usd must be a finite positive number, got ${JSON.stringify(budgetRaw)}`);
  }
  if (!Number.isFinite(programCapUsd) || programCapUsd <= 0) {
    throw new Error(`--program-cap-usd must be a finite positive number, got ${JSON.stringify(capRaw)}`);
  }
  if (budgetUsd > programCapUsd) {
    throw new Error(`--budget-usd (${budgetUsd}) cannot exceed --program-cap-usd (${programCapUsd})`);
  }
  return { keylessUpstream: null, paidWindow, budgetUsd, programCapUsd };
}

export function isTerminalAnswerOutcome(
  outcome: AnswerRow['outcome'],
  retryMayHaveBilled = false,
): boolean {
  if (outcome === 'scored' || outcome === 'safety_stop' || outcome === 'does_not_fit') return true;
  if (outcome === 'may_have_billed') return !retryMayHaveBilled;
  return false;
}

export function isAnswerRowDone(
  row: Pick<AnswerRow, 'outcome' | 'context_sha256'>,
  curCtx: Pick<ContextRow, 'context_sha256'> | undefined,
  retryMayHaveBilled = false,
): boolean {
  if (row.outcome === 'may_have_billed') return !retryMayHaveBilled;
  if (!isTerminalAnswerOutcome(row.outcome, retryMayHaveBilled)) return false;
  if (curCtx && row.context_sha256 && row.context_sha256 !== curCtx.context_sha256) return false;
  return true;
}

export function chatCacheDirForArm(
  out: string,
  pilot: boolean,
  arm: ArmName,
  campaign: CampaignConfig,
): string {
  const root = join(out, pilot ? 'pilot-chat-cache' : 'chat-cache');
  return campaign.gbrainArms.length > 1 ? join(root, slug(arm)) : root;
}

export function panelItemHash(item: PanelItem): string {
  return sha256(panelPrompt(LOCOMO_PANEL_TASK, item));
}

export function completedPanelVoteIds(
  rows: ReadonlyArray<{ id: string; error?: string; item_sha256?: string; may_have_billed?: boolean }>,
  opts: { expectedHashes?: ReadonlyMap<string, string>; retryMayHaveBilled?: boolean } = {},
): Set<string> {
  const matching = opts.expectedHashes
    ? rows.filter(r => r.item_sha256 !== undefined && opts.expectedHashes!.get(r.id) === r.item_sha256)
    : rows;
  const latest = latestBy(matching, r => r.id);
  const done = new Set<string>();
  for (const [id, row] of latest) {
    if (!row.error) done.add(id);
    else if (row.may_have_billed && !opts.retryMayHaveBilled) done.add(id);
  }
  return done;
}

export interface RetrievalGateCheck {
  receiptPresent: boolean;
  receiptCommitMatches: boolean;
  receiptVersionMatches: boolean;
  uniqueQuestionIds: number;
  deferredPages: number;
  rerankMissing: number;
}

export function validatePublicationGate(input: {
  expectedQuestions: number;
  armCoverage: ReadonlyArray<{ reader: string; arm: ArmName; accounted: number; readerErrors: number; judgeErrors: number }>;
  panelReports: Readonly<Record<string, { check?: { passes?: boolean }; judgment_pool_sha256?: string }>>;
  requiredJudges: readonly string[];
  retrievalCheck?: RetrievalGateCheck;
  expectedJudgmentPoolSha?: Readonly<Record<string, string>>;
  questionSelectionCheck?: { valid: boolean; reason?: string };
  particleProvenanceMissing?: ReadonlyArray<string>;
  contextConsistencyFailures?: ReadonlyArray<string>;
}): { passes: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.questionSelectionCheck && !input.questionSelectionCheck.valid) {
    reasons.push(input.questionSelectionCheck.reason ?? 'questions.json does not match frozen 200-question LoCoMo10 S3 selection');
  }
  if (input.retrievalCheck) {
    const rc = input.retrievalCheck;
    if (!rc.receiptPresent) reasons.push('missing retrieve-receipt.json');
    else {
      if (!rc.receiptCommitMatches) reasons.push('retrieve-receipt.json gbrain_commit does not match campaign target');
      if (!rc.receiptVersionMatches) reasons.push('retrieve-receipt.json gbrain_version does not match campaign target');
    }
    if (rc.uniqueQuestionIds < input.expectedQuestions) {
      reasons.push(`incomplete retrieval coverage: ${rc.uniqueQuestionIds}/${input.expectedQuestions} expected questions`);
    }
    if (rc.deferredPages > 0) reasons.push(`retrieval has deferred embedding pages: ${rc.deferredPages}`);
    if (rc.rerankMissing > 0) reasons.push(`retrieval has missing rerank queries: ${rc.rerankMissing}`);
  }
  for (const c of input.armCoverage) {
    if (c.accounted < input.expectedQuestions) {
      reasons.push(`incomplete coverage for ${c.reader} / ${c.arm}: ${c.accounted}/${input.expectedQuestions}`);
    }
    if (c.readerErrors > 0) {
      reasons.push(`unresolved reader errors for ${c.reader} / ${c.arm}: ${c.readerErrors}`);
    }
    if (c.judgeErrors > 0) {
      reasons.push(`judge errors present for ${c.reader} / ${c.arm}: ${c.judgeErrors}`);
    }
  }
  for (const j of input.requiredJudges) {
    const rep = input.panelReports[j];
    if (!rep) reasons.push(`missing R138 panel report for judge ${j}`);
    else {
      if (rep.check?.passes !== true) reasons.push(`R138 panel check did not pass for judge ${j}`);
      const expectedPoolSha = input.expectedJudgmentPoolSha?.[j];
      if (expectedPoolSha !== undefined) {
        if (!rep.judgment_pool_sha256) {
          reasons.push(`R138 panel report for judge ${j} is missing judgment_pool_sha256 binding`);
        } else if (rep.judgment_pool_sha256 !== expectedPoolSha) {
          reasons.push(`R138 panel report for judge ${j} judgment_pool_sha256 mismatch (expected ${expectedPoolSha}, got ${rep.judgment_pool_sha256})`);
        }
      }
    }
  }
  if (input.particleProvenanceMissing && input.particleProvenanceMissing.length > 0) {
    reasons.push(
      `missing Particle req.sent or response_meta.weight_version provenance on ${input.particleProvenanceMissing.length} row(s) (first: ${input.particleProvenanceMissing[0]})`,
    );
  }
  if (input.contextConsistencyFailures && input.contextConsistencyFailures.length > 0) {
    reasons.push(
      `answer/context consistency failure on ${input.contextConsistencyFailures.length} check(s) (first: ${input.contextConsistencyFailures[0]})`,
    );
  }
  return { passes: reasons.length === 0, reasons };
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

export function parseArmFlag(argv: readonly string[]): string | undefined {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let nextVal: string | undefined;
    if (a === '--arm') {
      const v = argv[i + 1];
      if (v === undefined || v.trim() === '' || v.startsWith('-')) {
        throw new Error('invalid --arm flag: missing arm value (refusing to widen to all arms)');
      }
      nextVal = v;
      i++;
    } else if (a.startsWith('--arm=')) {
      const v = a.slice('--arm='.length);
      if (v.trim() === '') {
        throw new Error('invalid --arm= flag: empty arm value (refusing to widen to all arms)');
      }
      nextVal = v;
    } else {
      continue;
    }
    if (raw !== undefined && raw !== nextVal) {
      throw new Error(`conflicting --arm flags: ${raw} vs ${nextVal}`);
    }
    raw = nextVal;
  }
  return raw;
}

export function parseDateRepackFlag(argv: readonly string[]): boolean {
  let seen: boolean | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let parsed: boolean;
    if (a.startsWith('--date-repack=')) {
      const val = a.slice('--date-repack='.length);
      if (val === 'true') parsed = true;
      else if (val === 'false') parsed = false;
      else throw new Error(`--date-repack must be true or false, got ${JSON.stringify(val)}`);
    } else if (a === '--date-repack') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        if (next === 'true') parsed = true;
        else if (next === 'false') parsed = false;
        else throw new Error(`--date-repack must be true or false, got ${JSON.stringify(next)}`);
        i++;
      } else {
        parsed = true;
      }
    } else {
      continue;
    }
    if (seen !== null && seen !== parsed) {
      throw new Error('conflicting --date-repack flags');
    }
    seen = parsed;
  }
  return seen ?? false;
}

export function assertContextDateRepackMatch(
  existing: ReadonlyArray<Pick<ContextRow, 'date_repack'>>,
  dateRepack: boolean,
): void {
  const mismatch = existing.find(row => Boolean(row.date_repack) !== dateRepack);
  if (mismatch) {
    throw new Error(
      `refusing to mix date_repack=${dateRepack} with existing contexts written under date_repack=${Boolean(mismatch.date_repack)}; use a fresh --out directory`,
    );
  }
}

export function acquireRetrieveLock(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(`another retrieve process already holds ${lockPath}; wait for it to finish or remove the stale lock`);
    }
    throw err;
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n');
  } finally {
    closeSync(fd);
  }
  return () => {
    try { rmSync(lockPath, { force: true }); } catch { /* ignore cleanup errors */ }
  };
}

export function parseCampaignFlag(argv: readonly string[]): CampaignId | null {
  let seen: CampaignId | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let raw: string | undefined;
    if (a.startsWith('--campaign=')) {
      raw = a.slice('--campaign='.length);
    } else if (a === '--campaign') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--campaign requires a campaign id');
      }
      raw = next;
      i++;
    } else {
      continue;
    }
    const resolved = resolveCampaign(raw).id;
    if (seen !== null && seen !== resolved) {
      throw new Error(`conflicting --campaign flags: ${seen} vs ${resolved}`);
    }
    seen = resolved;
  }
  return seen;
}

export function parseOutDirFlag(argv: readonly string[]): string | null {
  const readOne = (name: string): string | null => {
    const eqPrefix = `${name}=`;
    let found: string | null = null;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      let val: string | null = null;
      if (a.startsWith(eqPrefix)) {
        val = a.slice(eqPrefix.length);
        if (!val.trim()) throw new Error(`${name} requires a directory path`);
      } else if (a === name) {
        const next = argv[i + 1];
        if (!next || next.startsWith('-')) throw new Error(`${name} requires a directory path`);
        val = next;
        i++;
      }
      if (val !== null) {
        if (found !== null) throw new Error(`duplicate ${name} flag`);
        found = val;
      }
    }
    return found;
  };
  const outVal = readOne('--out');
  const outDirVal = readOne('--out-dir');
  if (outVal !== null && outDirVal !== null && resolve(outVal) !== resolve(outDirVal)) {
    throw new Error(`conflicting --out (${outVal}) and --out-dir (${outDirVal})`);
  }
  return outVal ?? outDirVal;
}

export function assertFreshOutDir(out: string): void {
  if (!existsSync(out)) return;
  const entries = readdirSync(out).sort();
  if (entries.length > 0) {
    throw new Error(
      `refusing to start in non-empty output directory ${out} (${entries.length} existing entr${entries.length === 1 ? 'y' : 'ies'}); pass a fresh empty --out / --out-dir directory`,
    );
  }
}

export function mergeRetrieveRuns(
  priorReceipt: { retrieve_runs?: Record<string, number>; budget_run_id?: string | null; ledger_status?: { run?: { committed_usd?: number } } } | null,
  nextRun: { runId: string; committedUsd: number } | null,
): { retrieve_runs: Record<string, number>; cumulative_retrieve_usd: number } {
  const runs: Record<string, number> = {};
  if (priorReceipt?.retrieve_runs && typeof priorReceipt.retrieve_runs === 'object') {
    for (const [k, v] of Object.entries(priorReceipt.retrieve_runs)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) runs[k] = v;
    }
  } else if (priorReceipt?.budget_run_id && typeof priorReceipt.ledger_status?.run?.committed_usd === 'number') {
    runs[priorReceipt.budget_run_id] = priorReceipt.ledger_status.run.committed_usd;
  }
  if (nextRun) {
    runs[nextRun.runId] = nextRun.committedUsd;
  }
  const total = Object.values(runs).reduce((s, v) => s + v, 0);
  return { retrieve_runs: runs, cumulative_retrieve_usd: total };
}

const RETRIEVE_OUT_TAG_RE = /^[a-f0-9]{12}$/;

function parseRetrieveRunner(
  runner: string,
  expectedPrefix: string,
  expectedPaidWindow?: string | null,
): { paidWindow: string; outTag: string | null } | null {
  if (!runner.startsWith(expectedPrefix)) return null;
  const rest = runner.slice(expectedPrefix.length);
  if (!rest) return null;
  if (expectedPaidWindow) {
    if (rest === expectedPaidWindow) return { paidWindow: expectedPaidWindow, outTag: null };
    const taggedPrefix = `${expectedPaidWindow}:`;
    if (rest.startsWith(taggedPrefix)) {
      const maybeTag = rest.slice(taggedPrefix.length);
      if (RETRIEVE_OUT_TAG_RE.test(maybeTag)) return { paidWindow: expectedPaidWindow, outTag: maybeTag };
    }
    return null;
  }
  const lastColon = rest.lastIndexOf(':');
  if (lastColon > 0) {
    const maybeTag = rest.slice(lastColon + 1);
    if (RETRIEVE_OUT_TAG_RE.test(maybeTag)) {
      return { paidWindow: rest.slice(0, lastColon), outTag: maybeTag };
    }
  }
  return { paidWindow: rest, outTag: null };
}

export function reconstructRetrieveRuns(
  priorReceipt: {
    retrieve_runs?: Record<string, number>;
    budget_run_id?: string | null;
    ledger_status?: { run?: { committed_usd?: number } };
    out_dir?: string | null;
    out_dir_sha256?: string | null;
    retrieve_run_provenance?: Record<string, string>;
  } | null,
  loggedRunIds: readonly string[],
  ledgerPath: string | null,
  pilot: boolean,
  options?: { existingRowCount?: number; paidWindow?: string | null; outDir?: string | null },
): { retrieve_runs: Record<string, number>; cumulative_retrieve_usd: number } {
  const loggedSet = new Set<string>(loggedRunIds.filter(id => typeof id === 'string' && id.trim().length > 0));
  const priorRuns = mergeRetrieveRuns(priorReceipt, null).retrieve_runs;
  const priorIds = Object.keys(priorRuns);
  const runs: Record<string, number> = {};
  const expectedPrefix = `e6-locomo-retrieve${pilot ? '-pilot' : ''}:`;
  const expectedWindow = options?.paidWindow ?? null;
  const expectedOutSha = options?.outDir ? retrieveOutDirSha256(options.outDir) : null;
  const expectedOutTag = options?.outDir ? retrieveOutDirTag(options.outDir) : null;
  const priorOutSha = typeof priorReceipt?.out_dir_sha256 === 'string' && priorReceipt.out_dir_sha256.trim()
    ? priorReceipt.out_dir_sha256.trim()
    : typeof priorReceipt?.out_dir === 'string' && priorReceipt.out_dir.trim()
      ? retrieveOutDirSha256(priorReceipt.out_dir)
      : null;
  if (expectedOutSha && priorOutSha && priorOutSha !== expectedOutSha) {
    throw new Error(
      `prior retrieve receipt output provenance mismatch (expected ${expectedOutSha}, got ${priorOutSha})`,
    );
  }
  const resolvedLedger = ledgerPath ? ledgerPaths(ledgerPath).ledger : null;
  const hasLedger = Boolean(resolvedLedger && existsSync(resolvedLedger));
  if ((loggedSet.size > 0 || priorIds.length > 0) && !hasLedger) {
    const ids = loggedSet.size > 0 ? [...loggedSet] : priorIds;
    throw new Error(
      `cannot recover ${loggedSet.size > 0 ? 'logged' : 'prior'} retrieve run(s) [${ids.join(', ')}]: budget ledger ${resolvedLedger ?? '(none)'} does not exist`,
    );
  }
  if (hasLedger && (loggedSet.size > 0 || priorIds.length > 0)) {
    const db = new Database(resolvedLedger!, { readonly: true });
    try {
      const observedWindows = new Set<string>(expectedWindow ? [expectedWindow] : []);
      const observedTags = new Set<string>(expectedOutTag ? [expectedOutTag] : []);
      for (const id of loggedSet) {
        const row = db.query('SELECT runner, committed_usd FROM runs WHERE run_id = ?').get(id) as { runner?: string; committed_usd?: number } | null;
        if (!row) {
          throw new Error(`cannot recover logged retrieve run ${id} from budget ledger ${resolvedLedger}`);
        }
        const parsed = typeof row.runner === 'string' ? parseRetrieveRunner(row.runner, expectedPrefix, expectedWindow) : null;
        if (!parsed) {
          throw new Error(
            `retrieve run ${id} has mismatched runner ${JSON.stringify(row.runner)} (expected ${JSON.stringify(expectedWindow ? `${expectedPrefix}${expectedWindow}` : expectedPrefix)})`,
          );
        }
        if (expectedOutTag && parsed.outTag !== null && parsed.outTag !== expectedOutTag) {
          throw new Error(
            `retrieve run ${id} has mismatched output tag ${parsed.outTag} (expected ${expectedOutTag})`,
          );
        }
        observedWindows.add(parsed.paidWindow);
        if (parsed.outTag) observedTags.add(parsed.outTag);
        if (typeof row.committed_usd === 'number' && Number.isFinite(row.committed_usd) && row.committed_usd >= 0) {
          runs[id] = row.committed_usd;
        } else {
          throw new Error(`cannot recover logged retrieve run ${id} from budget ledger ${resolvedLedger}`);
        }
      }
      for (const id of priorIds) {
        if (loggedSet.has(id)) continue;
        const row = db.query('SELECT runner, committed_usd FROM runs WHERE run_id = ?').get(id) as { runner?: string; committed_usd?: number } | null;
        if (!row) {
          throw new Error(`cannot verify prior retrieve receipt run ${id} against budget ledger ${resolvedLedger}`);
        }
        const anyParsed = typeof row.runner === 'string' ? parseRetrieveRunner(row.runner, expectedPrefix, null) : null;
        if (!anyParsed) {
          throw new Error(
            `retrieve run ${id} has mismatched runner ${JSON.stringify(row.runner)} (expected ${JSON.stringify(expectedWindow ? `${expectedPrefix}${expectedWindow}` : expectedPrefix)})`,
          );
        }
        const parsed = expectedWindow
          ? parseRetrieveRunner(row.runner!, expectedPrefix, expectedWindow)
          : anyParsed;
        if (!parsed || (observedWindows.size > 0 && !observedWindows.has(parsed.paidWindow))) {
          if (loggedSet.size === 0 && expectedWindow) {
            throw new Error(
              `retrieve run ${id} has mismatched runner ${JSON.stringify(row.runner)} (expected ${JSON.stringify(`${expectedPrefix}${expectedWindow}`)})`,
            );
          }
          // Foreign-window run carried in an older polluted receipt: skip when local window is established.
          continue;
        }
        if (typeof row.committed_usd !== 'number' || !Number.isFinite(row.committed_usd) || row.committed_usd < 0) {
          throw new Error(`cannot verify prior retrieve receipt run ${id} committed_usd against budget ledger ${resolvedLedger}`);
        }
        if (parsed.outTag !== null) {
          if (expectedOutTag && parsed.outTag !== expectedOutTag) {
            throw new Error(
              `cannot attribute prior-only retrieve run ${id}: output tag ${parsed.outTag} does not match expected ${expectedOutTag}`,
            );
          }
          if (!expectedOutTag && (observedTags.size === 0 || !observedTags.has(parsed.outTag))) {
            throw new Error(
              `cannot verify output-specific provenance for prior-only retrieve run ${id}: pass outDir matching tag ${parsed.outTag}`,
            );
          }
          runs[id] = row.committed_usd;
          continue;
        }
        // Legacy untagged prior-only run ID: require explicit output-specific provenance on priorReceipt.
        const hasOutputProvenance = Boolean(
          expectedOutSha &&
          priorOutSha === expectedOutSha &&
          (priorReceipt?.retrieve_run_provenance?.[id] === expectedOutSha || priorReceipt?.budget_run_id === id),
        );
        if (!hasOutputProvenance) {
          throw new Error(
            `cannot verify output-specific provenance for legacy prior-only retrieve run ${id}; refusing to attribute untagged prior run without matching output directory provenance`,
          );
        }
        runs[id] = row.committed_usd;
      }
    } finally {
      db.close();
    }
  }
  const missingLogged = [...loggedSet].filter(id => runs[id] === undefined);
  if (missingLogged.length > 0) {
    throw new Error(`cannot recover logged retrieve run(s) [${missingLogged.join(', ')}] from budget ledger ${resolvedLedger ?? '(none)'}`);
  }
  if ((options?.existingRowCount ?? 0) > 0 && Object.keys(runs).length === 0) {
    throw new Error(
      `cannot publish retrieve receipt with zero attributable budget runs for ${options!.existingRowCount} pre-existing retrieval row(s); missing retrieve-runs log and prior receipt run IDs`,
    );
  }
  const total = Object.values(runs).reduce((s, v) => s + v, 0);
  return { retrieve_runs: runs, cumulative_retrieve_usd: total };
}

function assertBoundLedgerHasPriorPreflightRun(
  canonicalLedger: string,
  paidWindow: string,
  expectedRunId?: string | null,
): void {
  if (!existsSync(canonicalLedger)) {
    throw new Error(
      `refusing live preflight retry: bound budget ledger ${canonicalLedger} is missing (cannot reset program cap for ${paidWindow})`,
    );
  }
  const expectedRunner = `e6-locomo-preflight:${paidWindow}`;
  const db = new Database(canonicalLedger, { readonly: true });
  try {
    if (expectedRunId && expectedRunId.trim()) {
      const row = db.query('SELECT run_id, runner FROM runs WHERE run_id = ?').get(expectedRunId) as { run_id?: string; runner?: string } | null;
      if (!row?.run_id || row.runner !== expectedRunner) {
        throw new Error(
          `refusing live preflight retry: bound budget ledger ${canonicalLedger} lacks prior preflight run ${expectedRunId} for ${paidWindow}`,
        );
      }
      return;
    }
    const row = db.query('SELECT run_id FROM runs WHERE runner = ? LIMIT 1').get(expectedRunner) as { run_id?: string } | null;
    if (!row?.run_id) {
      throw new Error(
        `refusing live preflight retry: bound budget ledger ${canonicalLedger} lacks prior preflight run for ${paidWindow}`,
      );
    }
  } finally {
    db.close();
  }
}

export interface PreflightLedgerBindingResult {
  bindingPath: string;
  created: boolean;
  hadPriorReceipt: boolean;
}

export function assertAndRecordPreflightLedgerBinding(
  out: string,
  campaign: CampaignConfig,
  paidWindow: string,
  ledgerPath: string,
): PreflightLedgerBindingResult {
  const canonicalLedger = ledgerPaths(ledgerPath).ledger;
  const bindingPath = join(out, 'preflight-ledger-binding.json');
  const receiptPath = join(out, 'preflight-receipt.json');
  const hadPriorReceipt = existsSync(receiptPath);
  const validatePrior = (
    prior: { paid_window?: string; budget_ledger_path?: string; campaign?: string; preflight_run_id?: string | null },
    requirePriorRun: boolean,
  ) => {
    if (prior.campaign && prior.campaign !== campaign.id) {
      throw new Error(
        `refusing live preflight for campaign ${campaign.id}: ${out} is already bound to campaign ${prior.campaign}; use a fresh --out directory`,
      );
    }
    if (prior.paid_window && prior.paid_window !== paidWindow) {
      throw new Error(
        `refusing live preflight for paid_window ${paidWindow}: ${out} is already bound to paid_window ${prior.paid_window}; use a fresh --out directory`,
      );
    }
    if (prior.budget_ledger_path) {
      const priorCanonical = ledgerPaths(prior.budget_ledger_path).ledger;
      if (priorCanonical !== canonicalLedger) {
        throw new Error(
          `refusing live preflight with budget ledger ${canonicalLedger}: ${out} is already bound to ${priorCanonical}; pass --budget-ledger ${priorCanonical}`,
        );
      }
      if (requirePriorRun) assertBoundLedgerHasPriorPreflightRun(canonicalLedger, paidWindow, prior.preflight_run_id);
    } else if (requirePriorRun) {
      assertBoundLedgerHasPriorPreflightRun(canonicalLedger, paidWindow, prior.preflight_run_id);
    }
  };

  if (!existsSync(bindingPath) && hadPriorReceipt) {
    const priorReceipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
      paid_window?: string;
      budget_ledger_path?: string;
      campaign?: string;
      preflight_run_id?: string | null;
    };
    validatePrior(priorReceipt, true);
  }

  mkdirSync(out, { recursive: true });
  const payload = JSON.stringify({
    schema: 'e6-locomo-preflight-ledger-binding/v1',
    campaign: campaign.id,
    paid_window: paidWindow,
    budget_ledger_path: canonicalLedger,
    bound_at: new Date().toISOString(),
  }, null, 2) + '\n';
  try {
    writeFileSync(bindingPath, payload, { flag: 'wx' });
    return { bindingPath, created: true, hadPriorReceipt };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    const winner = JSON.parse(readFileSync(bindingPath, 'utf8')) as {
      paid_window?: string;
      budget_ledger_path?: string;
      campaign?: string;
      preflight_run_id?: string | null;
    };
    validatePrior(winner, true);
    return { bindingPath, created: false, hadPriorReceipt };
  }
}

export function assertLivePreflightGate(
  out: string,
  campaign: CampaignConfig,
  paidWindow?: string | null,
  ledgerPath?: string | null,
): void {
  if (!campaign.requireLaunchGatesBeforeCounted) return;
  const preflightPath = join(out, 'preflight-receipt.json');
  if (!existsSync(preflightPath)) {
    throw new Error(`refusing paid run without passing live preflight receipt at ${preflightPath}; run preflight --live-keys first`);
  }
  const pf = JSON.parse(readFileSync(preflightPath, 'utf8')) as {
    ok?: boolean;
    mode?: string;
    campaign?: string;
    paid_window?: string;
    checked_at?: string;
    gbrain_commit?: string;
    gbrain_version?: string;
    budget_ledger_path?: string;
    preflight_run_id?: string | null;
  };
  const validCheckedAt = typeof pf.checked_at === 'string' && !Number.isNaN(Date.parse(pf.checked_at));
  const validWindow = typeof pf.paid_window === 'string' && VALID_WINDOW_RE.test(pf.paid_window);
  if (
    pf.ok !== true ||
    pf.mode !== 'live' ||
    pf.campaign !== campaign.id ||
    pf.gbrain_commit !== campaign.gbrainCommit ||
    pf.gbrain_version !== campaign.gbrainVersion ||
    !validCheckedAt ||
    !validWindow ||
    (paidWindow !== undefined && pf.paid_window !== paidWindow)
  ) {
    throw new Error(`preflight receipt ${preflightPath} does not match passing live preflight for ${campaign.id}${paidWindow ? ` (paid_window=${paidWindow})` : ''}`);
  }
  if (typeof pf.budget_ledger_path !== 'string' || !pf.budget_ledger_path.trim()) {
    throw new Error(`preflight receipt ${preflightPath} is missing canonical budget_ledger_path; re-run preflight --live-keys`);
  }
  if (typeof pf.preflight_run_id !== 'string' || !pf.preflight_run_id.trim()) {
    throw new Error(`preflight receipt ${preflightPath} is missing preflight_run_id; re-run preflight --live-keys`);
  }
  const receiptLedger = ledgerPaths(pf.budget_ledger_path).ledger;
  if (ledgerPath !== undefined) {
    if (!ledgerPath || !ledgerPath.trim()) {
      throw new Error(`refusing paid run: missing --budget-ledger path (expected ${receiptLedger})`);
    }
    const requestedLedger = ledgerPaths(ledgerPath).ledger;
    if (requestedLedger !== receiptLedger) {
      throw new Error(
        `refusing paid run: --budget-ledger ${requestedLedger} does not match live preflight receipt budget_ledger_path ${receiptLedger}`,
      );
    }
  }
  if (!existsSync(receiptLedger)) {
    throw new Error(`refusing paid run: canonical budget ledger ${receiptLedger} bound by ${preflightPath} does not exist`);
  }
  const expectedRunner = `e6-locomo-preflight:${pf.paid_window}`;
  const db = new Database(receiptLedger, { readonly: true });
  try {
    const row = db.query('SELECT run_id, runner FROM runs WHERE run_id = ?').get(pf.preflight_run_id) as { run_id?: string; runner?: string } | null;
    if (!row?.run_id || row.runner !== expectedRunner) {
      throw new Error(
        `refusing paid run: preflight_run_id ${pf.preflight_run_id} is not recorded in budget ledger ${receiptLedger} for ${expectedRunner}`,
      );
    }
  } finally {
    db.close();
  }
}

export function assertValidPilotQuestions(
  pilotQuestions: readonly MemoryQuestion[],
  campaign: CampaignConfig,
  pilotQuestionsPath: string,
  expectedSelection: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection(),
): void {
  if (!Array.isArray(pilotQuestions) || pilotQuestions.length === 0) {
    throw new Error(`refusing run: empty ${pilotQuestionsPath}`);
  }
  if (campaign.exactPilotCount !== undefined && pilotQuestions.length !== campaign.exactPilotCount) {
    throw new Error(
      `refusing run: ${campaign.id} requires exactly ${campaign.exactPilotCount} pilot questions in ${pilotQuestionsPath}, got ${pilotQuestions.length}`,
    );
  }
  const seenPilotIds = new Set<string>();
  for (const pq of pilotQuestions) {
    if (typeof pq?.id !== 'string' || !pq.id.trim()) {
      throw new Error(`refusing run: ${pilotQuestionsPath} contains a pilot question with a missing id`);
    }
    if (seenPilotIds.has(pq.id)) {
      throw new Error(`refusing run: ${pilotQuestionsPath} contains duplicate pilot question id ${pq.id}`);
    }
    seenPilotIds.add(pq.id);
  }
  if (campaign.exactPilotCount !== undefined) {
    const expectedPilot = selectPilotQuestions(expectedSelection as unknown as MemoryQuestion[], campaign.exactPilotCount);
    const expectedPilotById = new Map(expectedPilot.map(e => [e.id, e as unknown as FrozenLocomoSelectionEntry]));
    for (const pq of pilotQuestions) {
      const exp = expectedPilotById.get(pq.id);
      if (!exp) {
        throw new Error(
          `refusing run: pilot question id ${pq.id} in ${pilotQuestionsPath} is not in the preregistered ${campaign.exactPilotCount}-question LoCoMo10 pilot set`,
        );
      }
      if (pq.conversation && pq.conversation !== exp.conversation) {
        throw new Error(`refusing run: pilot question ${pq.id} conversation mismatch (${pq.conversation} !== ${exp.conversation})`);
      }
      if (pq.category && pq.category !== exp.category) {
        throw new Error(`refusing run: pilot question ${pq.id} category mismatch (${pq.category} !== ${exp.category})`);
      }
      if (typeof pq.question === 'string' && sha256(pq.question) !== exp.question_sha256) {
        throw new Error(`refusing run: pilot question ${pq.id} content digest mismatch against frozen selection`);
      }
      if (typeof pq.answer === 'string' && sha256(pq.answer) !== exp.answer_sha256) {
        throw new Error(`refusing run: pilot question ${pq.id} reference answer digest mismatch against frozen selection`);
      }
    }
  }
}

export function assertCountedLaunchGates(
  out: string,
  campaign: CampaignConfig,
  paidWindow?: string | null,
  ledgerPath?: string | null,
  expectedSelection: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection(),
): void {
  if (!campaign.requireLaunchGatesBeforeCounted) return;
  assertLivePreflightGate(out, campaign, paidWindow, ledgerPath);
  const pilotQuestionsPath = join(out, 'pilot-questions.json');
  if (!existsSync(pilotQuestionsPath)) {
    throw new Error(`refusing counted run without ${pilotQuestionsPath}; run prepare and --pilot stages first`);
  }
  const pilotQuestions = JSON.parse(readFileSync(pilotQuestionsPath, 'utf8')) as MemoryQuestion[];
  assertValidPilotQuestions(pilotQuestions, campaign, pilotQuestionsPath, expectedSelection);
  const pilotRetrievePath = join(out, 'pilot-retrieve-receipt.json');
  if (!existsSync(pilotRetrievePath)) {
    throw new Error(`refusing counted run without completed pilot retrieve receipt at ${pilotRetrievePath}; run --pilot stages first`);
  }
  const pr = JSON.parse(readFileSync(pilotRetrievePath, 'utf8')) as {
    pilot?: boolean;
    campaign?: string;
    date_repack?: boolean;
    gbrain_commit?: string;
    gbrain_version?: string;
    questions_retrieved?: number;
    fidelity?: { embedding_deferred_pages?: number; rerank_missing_queries?: number };
    arm_token_stats?: Record<string, { questions?: number }>;
  };
  if (
    pr.pilot !== true ||
    pr.campaign !== campaign.id ||
    (campaign.dateRepackRequired && pr.date_repack !== true) ||
    pr.gbrain_commit !== campaign.gbrainCommit ||
    pr.gbrain_version !== campaign.gbrainVersion ||
    pr.questions_retrieved !== pilotQuestions.length ||
    (pr.fidelity?.embedding_deferred_pages ?? 1) !== 0 ||
    (pr.fidelity?.rerank_missing_queries ?? 1) !== 0
  ) {
    throw new Error(`pilot retrieve receipt ${pilotRetrievePath} failed launch-gate validation for ${campaign.id} (expected ${pilotQuestions.length} pilot questions)`);
  }
  if (campaign.gbrainArms.length > 1) {
    for (const spec of campaign.gbrainArms) {
      if ((pr.arm_token_stats?.[spec.arm]?.questions ?? 0) !== pilotQuestions.length) {
        throw new Error(
          `pilot retrieve receipt ${pilotRetrievePath} is missing complete arm_token_stats for ${spec.arm} (expected ${pilotQuestions.length} questions)`,
        );
      }
    }
  }
  const pilotArms = campaignArms(campaign);
  const pilotJudgments = new Map<string, JudgmentRow>();
  for (const j of requiredJudgesForCampaign(campaign)) {
    for (const row of readJsonl<JudgmentRow>(join(out, 'pilot', 'judgments', `${slug(j)}.ndjson`))) {
      pilotJudgments.set(`${row.arm}|${row.reader}|${row.question_id}`, row);
    }
  }
  for (const reader of campaign.readers) {
    for (const arm of pilotArms) {
      const ansPath = join(out, 'pilot', 'answers', arm, `${slug(reader)}.ndjson`);
      const ansByQ = latestBy(readJsonl<AnswerRow>(ansPath), r => r.question_id);
      let scoredCount = 0;
      for (const pq of pilotQuestions) {
        const a = ansByQ.get(pq.id);
        if (!a) {
          throw new Error(`refusing counted run: missing pilot answer for ${reader} / ${arm} / ${pq.id} (${ansPath})`);
        }
        if (
          a.outcome === 'does_not_fit' ||
          a.outcome === 'reader_error' ||
          a.outcome === 'budget_not_run' ||
          a.outcome === 'may_have_billed' ||
          (a.outcome !== 'scored' && a.outcome !== 'safety_stop')
        ) {
          throw new Error(`refusing counted run: failed pilot answer (${a.outcome}) for ${reader} / ${arm} / ${pq.id}`);
        }
        if (a.outcome === 'safety_stop' || a.safety_stop) {
          if (
            campaign.requireJudgmentAnswerDigest &&
            reader.startsWith('particle:') &&
            !hasRequiredParticleProvenance(a, { isSafetyStop: true })
          ) {
            throw new Error(
              `refusing counted run: missing Particle req.sent or response_meta.weight_version provenance on pilot safety_stop answer for ${reader} / ${arm} / ${pq.id}`,
            );
          }
        }
        if (a.outcome === 'scored') {
          scoredCount++;
          if (campaign.requireJudgmentAnswerDigest && reader.startsWith('particle:') && !hasRequiredParticleProvenance(a, { isSafetyStop: false })) {
            throw new Error(
              `refusing counted run: missing Particle req.sent or response_meta.weight_version provenance on pilot answer for ${reader} / ${arm} / ${pq.id}`,
            );
          }
          const j = pilotJudgments.get(`${arm}|${reader}|${pq.id}`);
          if (!j || j.outcome !== 'scored' || j.score === null) {
            throw new Error(`refusing counted run: missing or failed pilot judgment for ${reader} / ${arm} / ${pq.id}`);
          }
          if (typeof a.text === 'string' && (campaign.requireJudgmentAnswerDigest || j.answer_sha256 !== undefined)) {
            const expectedDigest = judgedAnswerDigest({ text: a.text, context_sha256: a.context_sha256 });
            if (j.answer_sha256 !== expectedDigest) {
              throw new Error(
                `refusing counted run: pilot judgment answer_sha256 mismatch for ${reader} / ${arm} / ${pq.id} (expected ${expectedDigest}, got ${j.answer_sha256 ?? 'missing'})`,
              );
            }
          }
        }
      }
      if (scoredCount === 0) {
        throw new Error(`refusing counted run: zero scored pilot answers for ${reader} / ${arm}`);
      }
    }
  }
}

export function assertPanelCompleteness(
  campaign: CampaignConfig,
  itemsCount: number,
  armCounts: Readonly<Record<string, number>>,
  readersSeen: ReadonlySet<string>,
  requiredReaders: readonly string[],
  distinctItemIdsCount: number = itemsCount,
): void {
  if (!campaign.exactPanelDraws) return;
  if (distinctItemIdsCount !== itemsCount) {
    throw new Error(`campaign ${campaign.id} panel draw contains duplicate item ids (${distinctItemIdsCount} distinct of ${itemsCount})`);
  }
  if (itemsCount !== campaign.exactPanelDraws) {
    throw new Error(`campaign ${campaign.id} requires exactly ${campaign.exactPanelDraws} panel draws, got ${itemsCount}`);
  }
  const arms = campaignArms(campaign);
  const exactPerArm = campaign.exactPanelDraws / arms.length;
  if (!Number.isInteger(exactPerArm)) {
    throw new Error(`campaign ${campaign.id} exactPanelDraws (${campaign.exactPanelDraws}) is not evenly divisible by ${arms.length} arms`);
  }
  for (const arm of arms) {
    const count = armCounts[arm] ?? 0;
    if (count !== exactPerArm) {
      throw new Error(`campaign ${campaign.id} requires exactly ${exactPerArm} panel draws for arm ${arm}, got ${count}`);
    }
  }
  for (const r of requiredReaders) {
    if (!readersSeen.has(r)) {
      throw new Error(`campaign ${campaign.id} panel draw is missing reader ${r}`);
    }
  }
}

export function resolvePilotCountForCampaign(pilotCount: number, campaign: CampaignConfig): number {
  if (!Number.isSafeInteger(pilotCount) || pilotCount < 1) {
    throw new Error(`--pilot-count must be a positive safe integer, got ${pilotCount}`);
  }
  if (campaign.exactPilotCount !== undefined && pilotCount !== campaign.exactPilotCount) {
    throw new Error(
      `campaign ${campaign.id} pins --pilot-count strictly to ${campaign.exactPilotCount} (got ${pilotCount})`,
    );
  }
  return pilotCount;
}

export interface FrozenLocomoSelectionEntry {
  id: string;
  conversation: string;
  category: string;
  abstention: boolean;
  gold: string[];
  question_sha256: string;
  answer_sha256: string;
}

const FROZEN_LOCOMO_S3_MANIFEST_PATH = join(import.meta.dir, '..', 'data', 'locomo10-s3-selection.json');
let cachedFrozenLocomoSelection: readonly FrozenLocomoSelectionEntry[] | null = null;

export function computeQuestionsSelectionSha256(entries: readonly FrozenLocomoSelectionEntry[]): string {
  const canonical = entries
    .map(e => [e.id, e.conversation, e.category, Boolean(e.abstention), [...(e.gold ?? [])], e.question_sha256, e.answer_sha256])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return sha256(JSON.stringify({ schema: 'locomo10-s3-selection/v1', entries: canonical }));
}

export function loadFrozenLocomoSelection(): readonly FrozenLocomoSelectionEntry[] {
  if (cachedFrozenLocomoSelection) return cachedFrozenLocomoSelection;
  const raw = JSON.parse(readFileSync(FROZEN_LOCOMO_S3_MANIFEST_PATH, 'utf8')) as {
    dataset_sha256?: string;
    total_questions?: number;
    selection_digest_sha256?: string;
    questions?: FrozenLocomoSelectionEntry[];
  };
  if (raw.dataset_sha256 !== EXPECTED_LOCOMO_SHA256 || !Array.isArray(raw.questions) || raw.questions.length !== 200) {
    throw new Error(`corrupt frozen LoCoMo10 S3 selection manifest at ${FROZEN_LOCOMO_S3_MANIFEST_PATH}`);
  }
  const actualDigest = computeQuestionsSelectionSha256(raw.questions);
  if (actualDigest !== raw.selection_digest_sha256) {
    throw new Error(
      `frozen LoCoMo10 S3 selection digest mismatch: expected ${raw.selection_digest_sha256}, computed ${actualDigest}`,
    );
  }
  cachedFrozenLocomoSelection = raw.questions;
  return cachedFrozenLocomoSelection;
}

export function checkFrozenQuestionSelection(
  questions: readonly Pick<MemoryQuestion, 'id' | 'conversation' | 'category' | 'abstention' | 'gold' | 'question' | 'answer'>[],
  expected: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection(),
): { valid: boolean; reason?: string } {
  const byId = new Map(expected.map(e => [e.id, e]));
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unexpected: string[] = [];
  const fieldMismatches: string[] = [];
  for (const q of questions) {
    if (seen.has(q.id)) duplicates.push(q.id);
    seen.add(q.id);
    const exp = byId.get(q.id);
    if (!exp) {
      unexpected.push(q.id);
      continue;
    }
    const goldMatch = JSON.stringify([...(q.gold ?? [])]) === JSON.stringify(exp.gold);
    const qSha = sha256(q.question ?? '');
    const aSha = sha256(q.answer ?? '');
    if (
      q.conversation !== exp.conversation ||
      q.category !== exp.category ||
      Boolean(q.abstention) !== exp.abstention ||
      !goldMatch ||
      qSha !== exp.question_sha256 ||
      aSha !== exp.answer_sha256
    ) {
      fieldMismatches.push(q.id);
    }
  }
  const missing = expected.filter(e => !seen.has(e.id)).map(e => e.id);
  if (duplicates.length > 0 || unexpected.length > 0 || missing.length > 0 || fieldMismatches.length > 0 || questions.length !== expected.length) {
    const parts: string[] = [`got ${questions.length} row(s) (${seen.size} unique) vs ${expected.length} frozen S3 question(s)`];
    if (duplicates.length > 0) parts.push(`${duplicates.length} duplicate(s) (e.g. ${duplicates.slice(0, 3).join(', ')})`);
    if (unexpected.length > 0) parts.push(`${unexpected.length} substituted/unexpected (e.g. ${unexpected.slice(0, 3).join(', ')})`);
    if (missing.length > 0) parts.push(`${missing.length} missing (e.g. ${missing.slice(0, 3).join(', ')})`);
    if (fieldMismatches.length > 0) parts.push(`${fieldMismatches.length} field/content mismatch(es) (e.g. ${fieldMismatches.slice(0, 3).join(', ')})`);
    return { valid: false, reason: `questions.json does not match frozen LoCoMo10 S3 selection: ${parts.join('; ')}` };
  }
  return { valid: true };
}

export function assertFrozenQuestionSelection(
  questions: readonly Pick<MemoryQuestion, 'id' | 'conversation' | 'category' | 'abstention' | 'gold' | 'question' | 'answer'>[],
  expected: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection(),
): void {
  const res = checkFrozenQuestionSelection(questions, expected);
  if (!res.valid) throw new Error(res.reason!);
}

export function assertCompleteJudgmentPool(input: {
  campaign: CampaignConfig;
  judge: string;
  readers: readonly string[];
  questions: readonly Pick<MemoryQuestion, 'id' | 'conversation' | 'category' | 'abstention' | 'gold' | 'question' | 'answer'>[];
  ansMap: ReadonlyMap<string, Pick<AnswerRow, 'outcome' | 'safety_stop'> & Partial<Pick<AnswerRow, 'text' | 'context_sha256'>>>;
  jRows: ReadonlyMap<string, Pick<JudgmentRow, 'judge' | 'outcome' | 'verdict' | 'score'> & Partial<Pick<JudgmentRow, 'answer_sha256'>>>;
  expectedSelection?: readonly FrozenLocomoSelectionEntry[];
}): void {
  const arms = campaignArms(input.campaign);
  if (!input.questions.length) {
    throw new Error(`cannot export/verify panel for ${input.judge}: empty question set`);
  }
  if (input.expectedSelection) {
    assertFrozenQuestionSelection(input.questions, input.expectedSelection);
  } else {
    const seen = new Set<string>();
    for (const q of input.questions) {
      if (seen.has(q.id)) {
        throw new Error(`cannot export/verify panel for ${input.judge}: duplicate question id ${q.id}`);
      }
      seen.add(q.id);
    }
  }
  for (const reader of input.readers) {
    for (const arm of arms) {
      for (const q of input.questions) {
        const key = `${arm}|${reader}|${q.id}`;
        const ans = input.ansMap.get(key);
        if (!ans) {
          throw new Error(`incomplete judgment pool for ${input.judge}: missing answer for ${reader} / ${arm} / ${q.id}`);
        }
        const isSafety = ans.safety_stop || ans.outcome === 'safety_stop';
        if (isSafety) continue;
        if (ans.outcome !== 'scored') {
          throw new Error(`incomplete judgment pool for ${input.judge}: unresolved answer outcome (${ans.outcome}) for ${reader} / ${arm} / ${q.id}`);
        }
        const j = input.jRows.get(key);
        if (!j || j.judge !== input.judge || j.outcome !== 'scored' || j.verdict === null || j.score === null) {
          throw new Error(`incomplete judgment pool for ${input.judge}: missing or failed judgment for ${reader} / ${arm} / ${q.id}`);
        }
        if (typeof ans.text === 'string' && (input.campaign.requireJudgmentAnswerDigest || j.answer_sha256 !== undefined)) {
          const expectedDigest = judgedAnswerDigest({ text: ans.text, context_sha256: ans.context_sha256 });
          if (j.answer_sha256 !== expectedDigest) {
            throw new Error(
              `incomplete judgment pool for ${input.judge}: judgment answer_sha256 mismatch for ${reader} / ${arm} / ${q.id} (expected ${expectedDigest}, got ${j.answer_sha256 ?? 'missing'})`,
            );
          }
        }
      }
    }
  }
}

export function computeJudgmentPoolSha256(input: {
  campaignId: CampaignId;
  judge: string;
  readers: readonly string[];
  arms: readonly ArmName[];
  questions: readonly Pick<MemoryQuestion, 'id'>[];
  ansMap: ReadonlyMap<string, Pick<AnswerRow, 'outcome' | 'safety_stop' | 'context_sha256' | 'text'>>;
  jRows: ReadonlyMap<string, Pick<JudgmentRow, 'judge' | 'outcome' | 'verdict' | 'score'> & Partial<Pick<JudgmentRow, 'answer_sha256'>>>;
}): string {
  const includeAnswerDigest = Boolean(CAMPAIGNS[input.campaignId]?.requireJudgmentAnswerDigest);
  const sortedArms = [...input.arms].sort();
  const sortedReaders = [...input.readers].sort();
  const sortedQIds = input.questions.map(q => q.id).sort();
  const entries: Array<unknown[]> = [];
  for (const arm of sortedArms) {
    for (const reader of sortedReaders) {
      for (const qid of sortedQIds) {
        const key = `${arm}|${reader}|${qid}`;
        const ans = input.ansMap.get(key);
        const j = input.jRows.get(key);
        const matchedJ = j && j.judge === input.judge ? j : null;
        const tuple: unknown[] = [
          arm,
          reader,
          qid,
          ans?.outcome ?? null,
          Boolean(ans?.safety_stop),
          ans?.context_sha256 ?? null,
          ans ? sha256(ans.text ?? '') : null,
          matchedJ?.outcome ?? null,
          matchedJ?.verdict ?? null,
          matchedJ?.score ?? null,
        ];
        if (includeAnswerDigest) tuple.push(matchedJ?.answer_sha256 ?? null);
        entries.push(tuple);
      }
    }
  }
  return sha256(JSON.stringify({
    schema: 'e6-locomo-judgment-pool/v1',
    campaign: input.campaignId,
    judge: input.judge,
    entries,
  }));
}

export function assertCampaignManifestMatch(
  explicitCampaign: CampaignId | null,
  manifest: { campaign?: string } | null,
): CampaignConfig {
  const manifestCampaign = manifest ? resolveCampaign(manifest.campaign ?? LEGACY_CAMPAIGN_ID).id : null;
  if (explicitCampaign !== null && manifestCampaign !== null && explicitCampaign !== manifestCampaign) {
    throw new Error(
      `campaign mismatch: --campaign ${explicitCampaign} does not match manifest.json campaign ${manifestCampaign}; use a fresh --out directory`,
    );
  }
  return resolveCampaign(explicitCampaign ?? manifestCampaign ?? LEGACY_CAMPAIGN_ID);
}

export function resolveCampaignForOutDir(argv: readonly string[], out: string): CampaignConfig {
  const explicit = parseCampaignFlag(argv);
  const manifestPath = join(out, 'manifest.json');
  const manifest = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { campaign?: string })
    : null;
  return assertCampaignManifestMatch(explicit, manifest);
}

export function resolveDateRepackForCampaign(argv: readonly string[], campaign: CampaignConfig): boolean {
  const hasExplicit = argv.includes('--date-repack') || argv.some(a => a.startsWith('--date-repack='));
  const parsed = parseDateRepackFlag(argv);
  if (campaign.dateRepackRequired) {
    if (hasExplicit && !parsed) {
      throw new Error(`campaign ${campaign.id} requires dateRepack=true (refusing --date-repack=false)`);
    }
    return true;
  }
  return parsed;
}

export function resolveAnalysisDateRepack(
  retrievals: ReadonlyArray<Pick<RetrievalRow, 'date_repack'>>,
  retrieveReceipt: { date_repack?: boolean } | null,
): boolean {
  const rowModes = new Set(retrievals.map(r => Boolean(r.date_repack)));
  if (rowModes.size > 1) {
    throw new Error('refusing to analyze mixed date_repack and default retrieval rows in the same output directory');
  }
  const fromRows = rowModes.size === 1 ? [...rowModes][0] : null;
  if (retrieveReceipt && fromRows !== null && Boolean(retrieveReceipt.date_repack) !== fromRows) {
    throw new Error(
      `refusing to analyze contradictory date_repack state: retrieve-receipt.json has ${Boolean(retrieveReceipt.date_repack)} while retrievals.ndjson has ${fromRows}`,
    );
  }
  return Boolean(retrieveReceipt?.date_repack ?? fromRows ?? false);
}

export interface CampaignPreflightOptions {
  campaign?: CampaignConfig;
  out?: string;
  requireFreshOut?: boolean;
  liveKeys?: boolean;
  paidWindow?: string | null;
  budgetAuth?: { ledgerPath: string; budgetUsd: number; programCapUsd: number } | null;
  gbrainSpec?: string | null;
  gbrainTargetOverride?: { commit: string | null; version: string | null; packageSha256?: string | null };
  plantedFaults?: readonly PlantedFault[];
  probes?: SelftestProbes;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  cwd?: string;
  bindingVerified?: boolean;
  onBudgetRunOpened?: (runId: string) => void;
}

export interface CampaignPreflightReport {
  schema: 'e6-locomo-preflight/v1';
  ok: true;
  campaign: CampaignId;
  mode: 'keyless' | 'live';
  paid_window?: string;
  preflight_run_id?: string;
  date_repack: boolean;
  gbrain_target: { commit: string; version: string; checked: boolean; source?: string; package_sha256?: string | null };
  arms: ArmName[];
  readers: string[];
  judges: Record<string, string>;
  panels: Record<string, { voters: string[]; families: string[] }>;
  selftest: KeylessSelftestReport;
  live_preflight?: FleetPreflightResult;
}

function probeProviderAndModel(url: string, init?: RequestInit): { provider: string | null; model: string | null } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { provider: null, model: null };
  }
  const host = parsedUrl.hostname.toLowerCase();
  let reqModel: string | null = null;
  if (typeof init?.body === 'string') {
    try {
      const b = JSON.parse(init.body) as { model?: unknown };
      if (typeof b?.model === 'string' && b.model.trim()) reqModel = b.model.trim();
    } catch { /* ignore unparseable request body */ }
  }
  if (host === 'api.anthropic.com') return { provider: 'anthropic', model: reqModel };
  if (host === 'api.openai.com') return { provider: 'openai', model: reqModel };
  if (host === 'openrouter.ai') return { provider: 'openrouter', model: reqModel };
  if (host === 'generativelanguage.googleapis.com') {
    const m = parsedUrl.pathname.match(/\/models\/([^/:]+):/);
    return { provider: 'gemini', model: m ? m[1]! : reqModel };
  }
  return { provider: null, model: reqModel };
}

export async function measurePreflightProbeCost(
  url: string,
  init: RequestInit | undefined,
  res: Response,
): Promise<{ usd: number; input_tokens: number; output_tokens: number } | null> {
  const rejected4xx = res.status >= 400 && res.status < 500
    ? { usd: 0, input_tokens: 0, output_tokens: 0 }
    : null;
  // Retain conservative reservation on HTTP 5xx or non-2xx/non-4xx responses when usage is unknown.
  if (res.status >= 500) return null;

  let parsed: unknown = null;
  try {
    parsed = await res.clone().json();
  } catch {
    return rejected4xx;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rejected4xx;
  }

  const { provider, model: reqModel } = probeProviderAndModel(url, init);
  if (!provider) return rejected4xx;

  const obj = parsed as Record<string, unknown>;
  if (provider === 'openrouter') {
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
      try {
        const measured = usageCost(
          {
            provider: 'openrouter',
            model: typeof obj.model === 'string' && obj.model ? obj.model : (reqModel ?? 'openrouter/auto'),
            kind: 'chat',
            input: 0,
            output: 0,
            inputTokens: 0,
            maxOutputTokens: 0,
          },
          parsed,
        );
        if (measured) return measured;
      } catch {
        return null;
      }
    }
    return rejected4xx;
  }

  const candidates = [
    typeof obj.modelVersion === 'string' ? obj.modelVersion.trim() : null,
    typeof obj.model === 'string' ? obj.model.trim() : null,
    reqModel,
  ].filter((m): m is string => Boolean(m));

  for (const candidate of candidates) {
    const price = chatPrice(`${provider}:${candidate}`);
    if (!price) continue;
    const reqPrice: RequestPrice = {
      provider,
      model: candidate,
      kind: 'chat',
      input: price.input,
      output: price.output,
      cache_read: price.cache_read,
      cache_write: price.cache_write,
      cache_write_12h: price.cache_write_12h,
      inputTokens: 0,
      maxOutputTokens: 0,
      ...(price.long ? { long: price.long } : {}),
    };
    try {
      const measured = usageCost(reqPrice, parsed);
      if (measured) return measured;
    } catch {
      return null;
    }
  }

  // Missing usage, empty body, or unpriced model alias: settle $0 only on 4xx rejection;
  // otherwise return null so the ledger retains the full conservative reservation.
  return rejected4xx;
}

export async function runCampaignPreflight(options: CampaignPreflightOptions = {}): Promise<CampaignPreflightReport> {
  const campaign = options.campaign ?? CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];
  if (options.requireFreshOut && options.out) {
    assertFreshOutDir(options.out);
  }

  const judges: Record<string, string> = {};
  for (const r of campaign.readers) {
    judges[r] = judgeForReader(r, campaign);
  }

  const groups = judgeGroupsForCampaign(campaign);
  const panels: Record<string, { voters: string[]; families: string[] }> = {};
  for (const grp of groups) {
    const opts = panelOptionsFor(grp.judge, campaign);
    const voters = panelFor(grp.judge, 'family', opts);
    const families = [...new Set(voters.map(v => v.family))];
    if (families.length < 3) {
      throw new Error(`R138 panel for ${grp.judge} has fewer than 3 distinct families: ${families.join(', ')}`);
    }
    const judgeFam = familyOf(grp.judge);
    if (families.includes(judgeFam)) {
      throw new Error(`R138 panel for ${grp.judge} includes judge's own family ${judgeFam}`);
    }
    if (grp.readers.some(r => familyOf(r) === 'google') && families.includes('google')) {
      throw new Error(`R138 panel for ${grp.judge} grades gemini readers but includes a google voter`);
    }
    panels[grp.judge] = { voters: voters.map(v => v.model), families };
  }

  if (options.liveKeys) {
    if (!options.paidWindow || !VALID_WINDOW_RE.test(options.paidWindow)) {
      throw new Error('preflight --live-keys requires explicit paidWindow authorization before contacting paid providers');
    }
    if (!options.budgetAuth || !options.budgetAuth.ledgerPath) {
      throw new Error('preflight --live-keys requires explicit budgetAuth (ledgerPath, budgetUsd, programCapUsd) before contacting paid providers');
    }
  }

  let gbrainChecked = false;
  let gbrainSource: string | undefined;
  let gbrainPkgSha: string | null | undefined;
  if (options.gbrainTargetOverride) {
    assertGbrainTarget(
      options.gbrainTargetOverride.commit,
      options.gbrainTargetOverride.version,
      campaign,
      options.gbrainTargetOverride.packageSha256,
    );
    gbrainChecked = true;
    gbrainSource = 'override';
    gbrainPkgSha = options.gbrainTargetOverride.packageSha256 ?? null;
  } else if (options.gbrainSpec || !campaign.requireExplicitGbrainFlag) {
    const gut = resolveGbrainUnderTest(options.gbrainSpec ?? null);
    const id = productIdentityFor(gut);
    const commit = gut.overlay?.build.commit ?? id.loaded_git_head ?? id.declared_sha;
    assertGbrainTarget(commit, gut.version, campaign, gut.overlay ? undefined : id.package_sha256);
    gbrainChecked = true;
    gbrainSource = gut.overlay ? 'overlay' : id.loaded_git_head ? 'git_head' : 'verified_package_sha256';
    gbrainPkgSha = id.package_sha256;
  }

  let pinGuardCaught = false;
  try {
    assertGbrainTarget('0000000000000000000000000000000000000000', campaign.gbrainVersion, campaign);
  } catch {
    pinGuardCaught = true;
  }
  if (!pinGuardCaught) throw new Error('planted-bug guard failed: assertGbrainTarget accepted a bogus commit');

  if (campaign.dateRepackRequired) {
    let flagGuardCaught = false;
    try {
      resolveDateRepackForCampaign(['--date-repack=false'], campaign);
    } catch {
      flagGuardCaught = true;
    }
    if (!flagGuardCaught) throw new Error('planted-bug guard failed: resolveDateRepackForCampaign accepted --date-repack=false');

    let mixGuardCaught = false;
    try {
      assertContextDateRepackMatch([{ date_repack: false }], true);
    } catch {
      mixGuardCaught = true;
    }
    if (!mixGuardCaught) throw new Error('planted-bug guard failed: assertContextDateRepackMatch accepted mixed contexts');
  }

  const preregInput = {
    path: campaign.preregistration,
    entryId: campaign.id,
    observedJudges: requiredJudgesForCampaign(campaign),
    cwd: options.cwd,
    requireDeclared: true,
  };

  if (campaign.gbrainArms.length > 1) {
    const files = new Set(campaign.gbrainArms.map(a => a.contextsFile));
    if (files.size !== campaign.gbrainArms.length) {
      throw new Error(`planted-bug guard failed: duplicate contextsFile across gbrainArms in ${campaign.id}`);
    }
    const arm5k = campaign.gbrainArms.find(a => a.arm === 'gbrain_5k');
    const arm12k = campaign.gbrainArms.find(a => a.arm === 'gbrain_12k');
    if (arm5k && arm12k && !(arm12k.budgetTokens > arm5k.budgetTokens && arm12k.budgetUnit === 'chars-per-4-approx')) {
      throw new Error('planted-bug guard failed: gbrain_12k budget spec does not exceed gbrain_5k continuity cap');
    }
  }

  if (options.liveKeys) {
    const bAuth = options.budgetAuth!;
    const canonicalLedger = ledgerPaths(bAuth.ledgerPath).ledger;
    let localBinding: PreflightLedgerBindingResult | null = null;
    if (options.out && options.paidWindow && !options.bindingVerified) {
      localBinding = assertAndRecordPreflightLedgerBinding(options.out, campaign, options.paidWindow, canonicalLedger);
    }
    const baseFetch = options.fetchImpl ?? globalThis.fetch;
    let run: BudgetRun;
    try {
      run = BudgetRun.open({
        runner: `e6-locomo-preflight:${options.paidWindow}`,
        budgetUsd: bAuth.budgetUsd,
        estimateUsd: 0.03,
        ledgerPath: canonicalLedger,
        programCapUsd: bAuth.programCapUsd,
        log: l => console.log(`[preflight] ${l}`),
      });
    } catch (err) {
      if (localBinding && localBinding.created && !localBinding.hadPriorReceipt) {
        try { rmSync(localBinding.bindingPath, { force: true }); } catch { /* ignore cleanup errors */ }
      }
      throw err;
    }
    options.onBudgetRunOpened?.(run.runId);
    const PROBE_RESERVE_USD = 0.01;
    let budgetError: Error | null = null;
    const guardedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      let resId: string;
      try {
        resId = run.reserve(PROBE_RESERVE_USD, `preflight:${url}`);
      } catch (err) {
        budgetError = err instanceof Error ? err : new Error(String(err));
        throw budgetError;
      }
      try {
        const res = await baseFetch(input, init);
        const measured = await measurePreflightProbeCost(url, init, res);
        run.settle(resId, measured);
        return res;
      } catch (err) {
        run.settle(resId, null);
        throw err;
      }
    }) as unknown as typeof fetch;
    let live: FleetPreflightResult;
    try {
      live = await assertFleetPreflight({
        plantedFaults: options.plantedFaults,
        probes: options.probes,
        preregistration: preregInput,
        requiredKeys: [...campaign.requiredProbeKeys],
        requiredNonProbedKeys: [...campaign.requiredNonProbedKeys],
        env: options.env,
        fetchImpl: guardedFetch,
      });
    } catch (err) {
      if (budgetError) throw budgetError;
      throw err;
    } finally {
      closeRun(canonicalLedger, run.runId);
    }
    return {
      schema: 'e6-locomo-preflight/v1',
      ok: true,
      campaign: campaign.id,
      mode: 'live',
      paid_window: options.paidWindow!,
      preflight_run_id: run.runId,
      date_repack: campaign.dateRepackRequired,
      gbrain_target: { commit: campaign.gbrainCommit, version: campaign.gbrainVersion, checked: gbrainChecked, source: gbrainSource, package_sha256: gbrainPkgSha },
      arms: campaignArms(campaign),
      readers: [...campaign.readers],
      judges,
      panels,
      selftest: live.selftest,
      live_preflight: live,
    };
  }

  const selftest = await runKeylessSelftest({
    plantedFaults: options.plantedFaults,
    probes: options.probes,
    preregistration: preregInput,
  });
  if (!selftest.ok) {
    const failed = selftest.checks.filter(c => !c.ok).map(c => `${c.id}: ${c.detail}`).join('; ');
    throw new Error(`keyless preflight selftest failed for ${campaign.id}: ${failed}`);
  }

  return {
    schema: 'e6-locomo-preflight/v1',
    ok: true,
    campaign: campaign.id,
    mode: 'keyless',
    date_repack: campaign.dateRepackRequired,
    gbrain_target: { commit: campaign.gbrainCommit, version: campaign.gbrainVersion, checked: gbrainChecked, source: gbrainSource, package_sha256: gbrainPkgSha },
    arms: campaignArms(campaign),
    readers: [...campaign.readers],
    judges,
    panels,
    selftest,
  };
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

export async function cmdPrepare(
  argv: readonly string[],
  out: string,
  pilotCount: number,
  corpusOverride?: Corpus,
) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const resolvedPilotCount = resolvePilotCountForCampaign(pilotCount, campaign);
  if (campaign.requireFreshOutDirOnPrepare || hasFlag(argv, '--require-empty-out')) {
    assertFreshOutDir(out);
  }
  mkdirSync(out, { recursive: true });
  const corpus = corpusOverride ?? loadCorpus('locomo');
  const actualSha = corpus.source.files[0]?.sha256;
  if (actualSha !== EXPECTED_LOCOMO_SHA256) {
    throw new Error(`locomo10.json sha256 mismatch: ${actualSha} !== ${EXPECTED_LOCOMO_SHA256}`);
  }
  const questions = selectCellQuestions(corpus.questions, ALL_SETS.S3.selection);
  const pilotQuestions = selectPilotQuestions(questions, resolvedPilotCount);
  const byCat: Record<string, number> = {};
  for (const q of questions) byCat[q.category] = (byCat[q.category] ?? 0) + 1;
  if (questions.length !== 200 || (byCat.adversarial ?? 0) < 40) {
    throw new Error(`unexpected S3 selection: n=${questions.length}, adversarial=${byCat.adversarial ?? 0}`);
  }

  const sanitizer = new Sanitizer(corpus, campaign.sanitizerScope);
  const fullCtx = new FullContextSystem('whole-history');
  const counter = readerCounter([...campaign.readers]);

  const pasteContexts: ContextRow[] = [];
  const fitSummary: Record<string, { fits: number; total: number; max_tokens: number }> = Object.fromEntries(
    campaign.readers.map(r => [r, { fits: 0, total: 0, max_tokens: 0 }]),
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
      const packedSessions = pack.source_ids
        .map(src => sessionMap.get(src))
        .filter((s): s is Session => Boolean(s));
      const renderedHistory = renderHistoryByEventTime(packedSessions);
      const approxContextTokens =
        APPROX_COUNTER.perReader(APPROX_COUNTER.measure(renderedHistory))['*'] ??
        Math.ceil(renderedHistory.length / 4);
      const approxPromptTokens = APPROX_COUNTER.perReader(APPROX_COUNTER.measure(pack.prompt))['*'] ?? pack.tokens;
      const readerPromptTokens = counter.perReader(counter.measure(pack.prompt));
      pasteContexts.push({
        question_id: q.id,
        conversation: q.conversation,
        category: q.category,
        arm: 'whole-conversation-paste',
        tokens: pack.tokens,
        budget_tokens: null,
        budget_unit: 'unbounded',
        approx_context_tokens: approxContextTokens,
        approx_prompt_tokens: approxPromptTokens,
        reader_context_tokens: { ...pack.reader_tokens },
        reader_prompt_tokens: readerPromptTokens,
        packed_sources: pack.source_ids.length,
        context_sha256: pack.context_sha256,
        prompt: pack.prompt,
      });
      for (const rd of campaign.readers) {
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
    campaign: campaign.id,
    gbrain_arm: campaign.gbrainArm,
    arms: campaignArms(campaign),
    gbrain_arms: campaign.gbrainArms,
    date_repack: campaign.dateRepackRequired,
    preregistration: campaign.preregistration,
    dataset: corpus.source,
    selection: ALL_SETS.S3.selection,
    total_questions: questions.length,
    conversations: corpus.conversations.length,
    by_category: byCat,
    pilot_questions: pilotQuestions.length,
    pilot_conversations: [...new Set(pilotQuestions.map(q => q.conversation))].sort(),
    readers: [...campaign.readers],
    judges: campaign.judgeForReader,
    gbrain_target: { commit: campaign.gbrainCommit, version: campaign.gbrainVersion },
    paste_fit: fitSummary,
    paste_token_stats: summarizeArmContexts('whole-conversation-paste', null, 'unbounded', pasteContexts, campaign.readers),
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, ...manifest }, null, 2));
}

export async function cmdRetrieve(argv: readonly string[], out: string) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const gbrainSpec = flag(argv, '--gbrain') ?? null;
  if (campaign.requireExplicitGbrainFlag && !gbrainSpec) {
    throw new Error('--gbrain <checkout>@<sha> is required');
  }
  const pilot = hasFlag(argv, '--pilot');
  const dateRepack = resolveDateRepackForCampaign(argv, campaign);
  const auth = parsePaidAuth(argv, 'retrieve');
  const ledgerPath = ledgerPaths(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite')).ledger;

  const questionsPath = join(out, pilot ? 'pilot-questions.json' : 'questions.json');
  const questions = JSON.parse(readFileSync(questionsPath, 'utf8')) as MemoryQuestion[];
  if (pilot) assertValidPilotQuestions(questions, campaign, questionsPath);
  else if (campaign.requireLaunchGatesBeforeCounted) assertFrozenQuestionSelection(questions);

  const gut = resolveGbrainUnderTest(gbrainSpec);
  const prod = productIdentityFor(gut);
  const resolvedCommit = gut.overlay?.build.commit ?? prod.loaded_git_head ?? prod.declared_sha;
  const gbrainCommitSource = gut.overlay ? 'overlay' : prod.loaded_git_head ? 'git_head' : 'verified_package_sha256';
  assertGbrainTarget(resolvedCommit, gut.version, campaign, gut.overlay ? undefined : prod.package_sha256);
  attestCampaignPreregistration(campaign);
  if (pilot) assertLivePreflightGate(out, campaign, auth.paidWindow, ledgerPath);
  else assertCountedLaunchGates(out, campaign, auth.paidWindow, ledgerPath);
  const corpus = loadCorpus('locomo');
  const targetConvs = [...new Set(questions.map(q => q.conversation))].sort();

  const outSha = retrieveOutDirSha256(out);
  const outTag = retrieveOutDirTag(out);
  const retrievalsPath = pilot ? join(out, 'pilot', 'retrievals.ndjson') : join(out, 'retrievals.ndjson');
  const armPaths = campaign.gbrainArms.map(spec => ({
    spec,
    path: pilot ? join(out, 'pilot', spec.contextsFile) : join(out, spec.contextsFile),
  }));
  const receiptPath = join(out, pilot ? 'pilot-retrieve-receipt.json' : 'retrieve-receipt.json');
  const runsLogPath = join(out, pilot ? 'pilot-retrieve-runs.ndjson' : 'retrieve-runs.ndjson');
  const lockPath = pilot ? join(out, 'pilot', '.retrieve.lock') : join(out, '.retrieve.lock');
  const releaseLock = acquireRetrieveLock(lockPath);
  try {
  const existingR = readJsonl<RetrievalRow>(retrievalsPath);
  const existingCByArm = new Map<GbrainArmName, ContextRow[]>();
  const allExistingC: ContextRow[] = [];
  for (const { spec, path } of armPaths) {
    const rows = readJsonl<ContextRow>(path);
    existingCByArm.set(spec.arm, rows);
    allExistingC.push(...rows);
  }
  assertContextDateRepackMatch([...allExistingC, ...existingR], dateRepack);
  const priorReceipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null;
  const preExistingLoggedRunIds = readJsonl<{ run_id?: string }>(runsLogPath).map(r => r.run_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (existingR.length > 0) {
    reconstructRetrieveRuns(priorReceipt, preExistingLoggedRunIds, ledgerPath, pilot, {
      existingRowCount: existingR.length,
      paidWindow: auth.paidWindow,
      outDir: out,
    });
  }
  const existingRByQ = latestBy(existingR, r => r.question_id);
  const existingCByArmByQ = new Map<GbrainArmName, Map<string, ContextRow>>(
    campaign.gbrainArms.map(spec => [spec.arm, latestBy(existingCByArm.get(spec.arm) ?? [], c => c.question_id)]),
  );
  const isQuestionPending = (qid: string) =>
    isRetrievalQuestionPending(campaign, qid, existingRByQ, existingCByArmByQ);
  const pendingConvs = targetConvs.filter(c => questions.some(q => q.conversation === c && isQuestionPending(q.id)));

  let runId: string | null = priorReceipt?.budget_run_id ?? null;
  let latestLedgerStatus = priorReceipt?.ledger_status ?? null;
  let totalDeferred = 0;
  let totalRerankMissing = 0;
  let totalReranked = 0;
  if (pendingConvs.length > 0) {
    const { run, guard } = startPaidRun(`e6-locomo-retrieve${pilot ? '-pilot' : ''}:${auth.paidWindow}:${outTag}`, {
      ledgerPath,
      budgetUsd: auth.budgetUsd,
      programCapUsd: auth.programCapUsd,
      estimateUsd: pilot ? 0.1 : 0.4,
      log: l => console.log(`[retrieve] ${l}`),
    });
    runId = run.runId;
    appendJsonl(runsLogPath, {
      run_id: run.runId,
      pilot,
      paid_window: auth.paidWindow,
      out_dir_sha256: outSha,
      out_dir_tag: outTag,
      started_at: new Date().toISOString(),
    });
    try {
    const gateway = await importGbrain<{ configureGateway: (c: Record<string, unknown>) => void }>(gut, 'src/core/ai/gateway.ts');
    gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: process.env });
    const mods: GbrainModules = {
      PGLiteEngine: (await importGbrain<{ PGLiteEngine: GbrainModules['PGLiteEngine'] }>(gut, 'src/core/pglite-engine.ts')).PGLiteEngine,
      importFromContent: (await importGbrain<{ importFromContent: GbrainModules['importFromContent'] }>(gut, 'src/core/import-file.ts')).importFromContent,
      hybridSearch: (await importGbrain<{ hybridSearch: GbrainModules['hybridSearch'] }>(gut, 'src/core/search/hybrid.ts')).hybridSearch,
    };
    const system = new GbrainShootoutSystem(mods, {}, { version: gut.version, commit: resolvedCommit ?? undefined }, { dateRepack });
    const sanitizer = new Sanitizer(corpus, campaign.sanitizerScope);
    const counter = readerCounter([...campaign.readers]);
    const byConv = new Map(corpus.conversations.map(c => [c.id, c]));

    for (const convId of pendingConvs) {
      const conv = byConv.get(convId)!;
      const ns = sanitizer.ns(convId);
      const deferredBefore = system.fidelity.embedding_deferred_pages;
      const rerankMissingBefore = system.fidelity.rerank_missing_queries;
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
      const deferredDelta = system.fidelity.embedding_deferred_pages - deferredBefore;
      if (deferredDelta > 0) {
        throw new Error(`gbrain retrieval fidelity failure on ${convId}: embedding_deferred_pages=${deferredDelta} (refusing to persist rows)`);
      }
      const lastEventTime = steps.map(s => s.event_time).filter((x): x is string => Boolean(x)).at(-1) ?? null;
      const fallbackDate = convFallbackDate(conv);

      const convQs = questions.filter(q => q.conversation === convId && isQuestionPending(q.id));
      const pendingR: RetrievalRow[] = [];
      const pendingCByArm = new Map<GbrainArmName, ContextRow[]>(campaign.gbrainArms.map(spec => [spec.arm, []]));
      for (const q of convQs) {
        const pq = sanitizer.question(q, lastEventTime);
        sanitizer.assertClean(pq.text, `question:${q.id}`);
        const res = await system.retrieve(ns, pq, { name: 'fixed-evidence', mode: 'fixed-evidence', settings: { limit: 40 } });
        validateSources(res.items, ingested);
        if (!res.accounting?.rerank_present) {
          throw new Error(`RERANKER_INACTIVE on ${q.id}: gbrain retrieval returned no rerank_score`);
        }
        const armPacks: Record<string, DeliveredPackMetrics> = {};
        let primaryPackRow: ContextRow | null = null;
        for (const spec of campaign.gbrainArms) {
          const packed = packGbrainArmContext(spec, q, res.items, {
            sessionOf: src => sessionMap.get(src),
            fallbackDate,
            readerCounter: counter,
            dateRepack,
          });
          armPacks[spec.arm] = packed.metrics;
          if (spec.arm === campaign.gbrainArm) primaryPackRow = packed.contextRow;
          pendingCByArm.get(spec.arm)!.push(packed.contextRow);
        }
        const primaryMetrics = armPacks[campaign.gbrainArm]!;
        const found5 = strictSources(res.items, 5).sources.map(src => sanitizer.sessionOf(ns, src)).filter((x): x is string => Boolean(x));
        const found10 = strictSources(res.items, 10).sources.map(src => sanitizer.sessionOf(ns, src)).filter((x): x is string => Boolean(x));
        const r5 = q.abstention || !q.gold.length ? null : recallAt(found5, q.gold, 5);
        const r10 = q.abstention || !q.gold.length ? null : recallAt(found10, q.gold, 10);

        pendingR.push({
          question_id: q.id,
          conversation: q.conversation,
          category: q.category,
          abstention: q.abstention,
          gold_count: q.gold.length,
          service_ms: Math.round(res.service_ms ?? 0),
          hits: res.items.length,
          rerank_present: Boolean(res.accounting?.rerank_present),
          embedding_deferred_pages: deferredDelta,
          recall_all_5: r5 ? r5.all : null,
          recall_any_5: r5 ? r5.any : null,
          recall_all_10: r10 ? r10.all : null,
          recall_any_10: r10 ? r10.any : null,
          packed_tokens: primaryPackRow?.tokens ?? primaryMetrics.packed_tokens,
          packed_sources: primaryMetrics.packed_sources,
          context_sha256: primaryMetrics.context_sha256,
          arm_packs: armPacks,
          ...(dateRepack ? { date_repack: true } : {}),
        });
      }
      const rerankMissingDelta = system.fidelity.rerank_missing_queries - rerankMissingBefore;
      if (rerankMissingDelta > 0) {
        throw new Error(`gbrain retrieval fidelity failure on ${convId}: rerank_missing_queries=${rerankMissingDelta} (refusing to persist rows)`);
      }
      for (const { spec, path } of armPaths) {
        const armPending = pendingCByArm.get(spec.arm)!;
        const armByQ = existingCByArmByQ.get(spec.arm)!;
        for (const row of armPending) { appendJsonl(path, row); armByQ.set(row.question_id, row); }
      }
      for (const row of pendingR) { appendJsonl(retrievalsPath, row); existingRByQ.set(row.question_id, row); }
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
    latestLedgerStatus = ledgerStatus({ ledgerPath, runId: run.runId });
  }

  const loggedRunIds = readJsonl<{ run_id?: string }>(runsLogPath).map(r => r.run_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (!runId && loggedRunIds.length > 0) {
    runId = loggedRunIds[loggedRunIds.length - 1]!;
    if (existsSync(ledgerPath)) latestLedgerStatus = ledgerStatus({ ledgerPath, runId });
  }
  const allR = latestBy(readJsonl<RetrievalRow>(retrievalsPath), r => r.question_id);
  const scopedR = questions.map(q => allR.get(q.id)).filter((r): r is RetrievalRow => Boolean(r));
  const { retrieve_runs, cumulative_retrieve_usd } = reconstructRetrieveRuns(priorReceipt, loggedRunIds, ledgerPath, pilot, {
    existingRowCount: scopedR.length,
    paidWindow: auth.paidWindow,
    outDir: out,
  });
  const persistedDeferred = scopedR.reduce((s, r) => s + (r.embedding_deferred_pages ?? 0), 0);
  const persistedRerankMissing = scopedR.filter(r => !r.rerank_present).length;
  if (scopedR.length !== questions.length || persistedDeferred > 0 || persistedRerankMissing > 0) {
    throw new Error(`gbrain retrieval receipt check failed: rows=${scopedR.length}/${questions.length}, deferred=${persistedDeferred}, rerank_missing=${persistedRerankMissing}`);
  }
  const armContextsByQ = new Map<GbrainArmName, Map<string, ContextRow>>();
  const armTokenStats: Record<string, ArmDeliveredTokenStats> = {};
  for (const { spec, path } of armPaths) {
    const byQ = latestBy(readJsonl<ContextRow>(path), c => c.question_id);
    armContextsByQ.set(spec.arm, byQ);
    const scopedC = questions.map(q => byQ.get(q.id)).filter((c): c is ContextRow => Boolean(c));
    if (scopedC.length !== questions.length) {
      throw new Error(`gbrain retrieval context check failed for ${spec.arm}: rows=${scopedC.length}/${questions.length}`);
    }
    armTokenStats[spec.arm] = summarizeArmContexts(spec.arm, spec.budgetTokens, spec.budgetUnit, scopedC, campaign.readers);
  }
  assertConsistentArmContexts(campaign, questions, allR, armContextsByQ);
  const answerable = scopedR.filter(r => r.recall_all_5 !== null);
  const receipt = {
    schema: 'e6-locomo-retrieve-receipt/v1',
    campaign: campaign.id,
    gbrain_arm: campaign.gbrainArm,
    gbrain_arms: campaign.gbrainArms,
    pilot,
    ...(dateRepack ? { date_repack: true } : {}),
    gbrain_commit: resolvedCommit,
    gbrain_commit_source: gbrainCommitSource,
    gbrain_version: gut.version,
    gbrain_package_sha256: prod.package_sha256,
    gbrain_tree: gut.overlay?.build.tree ?? null,
    out_dir_sha256: outSha,
    out_dir_tag: outTag,
    budget_run_id: runId,
    retrieve_runs,
    retrieve_run_provenance: Object.fromEntries(Object.keys(retrieve_runs).map(id => [id, outSha])),
    cumulative_retrieve_usd,
    questions_retrieved: scopedR.length,
    answerable_questions: answerable.length,
    recall_all_5: answerable.length ? answerable.reduce((s, r) => s + r.recall_all_5!, 0) / answerable.length : null,
    recall_any_5: answerable.length ? answerable.reduce((s, r) => s + r.recall_any_5!, 0) / answerable.length : null,
    recall_all_10: answerable.length ? answerable.reduce((s, r) => s + r.recall_all_10!, 0) / answerable.length : null,
    recall_any_10: answerable.length ? answerable.reduce((s, r) => s + r.recall_any_10!, 0) / answerable.length : null,
    arm_token_stats: armTokenStats,
    fidelity: { embedding_deferred_pages: persistedDeferred, rerank_missing_queries: persistedRerankMissing, reranked_queries: scopedR.filter(r => r.rerank_present).length },
    ledger_status: latestLedgerStatus,
    program_ledger_status: existsSync(ledgerPath) ? ledgerStatus({ ledgerPath }) : null,
  };
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
  } finally {
    releaseLock();
  }
}

export async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`concurrency must be a positive safe integer, got ${concurrency}`);
  }
  if (!items.length) return;
  let idx = 0;
  let failed = false;
  let firstError: unknown = undefined;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed) {
      const i = idx++;
      if (i >= items.length) return;
      try {
        await fn(items[i]);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (failed) throw firstError;
}

export async function cmdAnswer(argv: readonly string[], out: string) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const arms = resolveArmSelection(parseArmFlag(argv), campaign);
  const readers = (flag(argv, '--readers') ?? campaign.readers.join(',')).split(',').filter(Boolean);
  for (const r of readers) judgeForReader(r, campaign);
  const pilot = hasFlag(argv, '--pilot');
  const retryMayHaveBilled = hasFlag(argv, '--retry-may-have-billed');
  const auth = parsePaidAuth(argv, 'answer');
  const concurrency = parsePositiveInt(flag(argv, '--concurrency'), 4, '--concurrency');
  const ledgerPath = ledgerPaths(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite')).ledger;
  attestCampaignPreregistration(campaign);
  if (pilot) assertLivePreflightGate(out, campaign, auth.paidWindow, ledgerPath);
  else assertCountedLaunchGates(out, campaign, auth.paidWindow, ledgerPath);

  const questionsPath = join(out, pilot ? 'pilot-questions.json' : 'questions.json');
  const questions = JSON.parse(readFileSync(questionsPath, 'utf8')) as MemoryQuestion[];
  if (pilot) assertValidPilotQuestions(questions, campaign, questionsPath);
  else if (campaign.requireLaunchGatesBeforeCounted) assertFrozenQuestionSelection(questions);
  const qIds = new Set(questions.map(q => q.id));

  const ctxByArm = new Map<ArmName, Map<string, ContextRow>>();
  for (const spec of campaign.gbrainArms) {
    const ctxPath = pilot ? join(out, 'pilot', spec.contextsFile) : join(out, spec.contextsFile);
    ctxByArm.set(spec.arm, latestBy(readJsonl<ContextRow>(ctxPath), c => c.question_id));
  }
  ctxByArm.set('whole-conversation-paste', latestBy(readJsonl<ContextRow>(join(out, 'paste-contexts.ndjson')), c => c.question_id));

  const { run, guard } = startPaidRun(`e6-locomo-answer${pilot ? '-pilot' : ''}:${auth.paidWindow}`, {
    ledgerPath,
    budgetUsd: auth.budgetUsd,
    programCapUsd: auth.programCapUsd,
    estimateUsd: null,
    log: l => console.log(`[answer] ${l}`),
  });

  const baseDir = pilot ? join(out, 'pilot', 'answers') : join(out, 'answers');
  const chatClientsByArm = new Map<ArmName, ChatClient>();
  const chatClientForArm = (arm: ArmName): ChatClient => {
    let client = chatClientsByArm.get(arm);
    if (!client) {
      client = new ChatClient(
        chatCacheDirForArm(out, pilot, arm, campaign),
        attempt => 2000 * 2 ** attempt,
        undefined,
        { holdMayHaveBilled: true },
      );
      chatClientsByArm.set(arm, client);
    }
    return client;
  };

  try {
    for (const reader of readers) {
      for (const arm of arms) {
        const outPath = join(baseDir, arm, `${slug(reader)}.ndjson`);
        const existing = latestBy(readJsonl<AnswerRow>(outPath), r => r.question_id);
        const armCtxMap = ctxByArm.get(arm);
        const done = new Set(
          [...existing.values()]
            .filter(r => isAnswerRowDone(r, armCtxMap?.get(r.question_id), retryMayHaveBilled))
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
            const ctx = ctxByArm.get(arm)?.get(q.id);
            if (!ctx) throw new Error(`missing context for ${arm} ${q.id}`);
            const deliveredPromptTokens = ctx.reader_prompt_tokens?.[reader] ?? ctx.approx_prompt_tokens ?? ctx.tokens;
            const t0 = performance.now();
            let row: AnswerRow;
            if (arm === 'whole-conversation-paste') {
              let pasteBudgetStop: Error | null = null;
              try {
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
                const okAttempt = res.attempts?.find(a => a.status === 'ok') ?? res.attempts?.at(-1);
                const respModel = okAttempt?.response_model ?? null;
                const pasteSent = okAttempt && okAttempt.output_limit !== undefined
                  ? {
                      effort_sent: okAttempt.effort_sent ?? null,
                      effort_effective: okAttempt.effort_effective ?? null,
                      output_limit: okAttempt.output_limit,
                    }
                  : undefined;
                const pasteMeta = okAttempt && okAttempt.status === 'ok' && okAttempt.weight_version !== undefined
                  ? { weight_version: okAttempt.weight_version ?? null }
                  : undefined;
                const outcome: AnswerRow['outcome'] = safety
                  ? 'safety_stop'
                  : res.timed_out
                    ? 'may_have_billed'
                    : (res.outcome as AnswerRow['outcome']);
                row = {
                  question_id: q.id,
                  conversation: q.conversation,
                  category: q.category,
                  arm,
                  reader,
                  outcome,
                  safety_stop: safety,
                  text: res.text,
                  finish: res.finish ?? null,
                  response_model: respModel,
                  usage,
                  usd,
                  latency_ms: Math.round(res.latency_ms),
                  context_sha256: ctx.context_sha256,
                  delivered_prompt_tokens: deliveredPromptTokens,
                  ...(pasteSent ? { sent: pasteSent } : {}),
                  ...(pasteMeta ? { response_meta: pasteMeta } : {}),
                  ...(res.error ? { error: res.error } : {}),
                };
                if (outcome === 'budget_not_run') {
                  pasteBudgetStop = new Error(res.error ?? 'budget_not_run');
                }
              } catch (e) {
                const msg = String((e as Error)?.message ?? e);
                const safety = isSafetyStop(null, msg);
                const isBudget = (e as Error)?.name === 'BudgetExceededError' || /budget_not_run|^budget:/i.test(msg);
                const mayBilled = !safety && !isBudget && compatMayHaveBilled(e);
                const errSent = (e as { sent?: AnswerRow['sent'] })?.sent;
                if (isBudget) throw e;
                row = {
                  question_id: q.id,
                  conversation: q.conversation,
                  category: q.category,
                  arm,
                  reader,
                  outcome: safety ? 'safety_stop' : mayBilled ? 'may_have_billed' : 'reader_error',
                  safety_stop: safety,
                  text: '',
                  finish: null,
                  response_model: null,
                  usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
                  usd: 0,
                  latency_ms: Math.round(performance.now() - t0),
                  context_sha256: ctx.context_sha256,
                  delivered_prompt_tokens: deliveredPromptTokens,
                  ...(errSent ? { sent: errSent } : {}),
                  error: msg.slice(0, 400),
                };
              }
              if (pasteBudgetStop) {
                appendJsonl(outPath, row);
                throw pasteBudgetStop;
              }
            } else {
              try {
                const res = await chatClientForArm(arm).chat(reader, ctx.prompt, {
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
                  delivered_prompt_tokens: deliveredPromptTokens,
                  ...(res.sent ? { sent: res.sent } : {}),
                  ...(res.response_meta ? { response_meta: res.response_meta } : {}),
                  ...(res.cached ? { cached: true } : {}),
                };
              } catch (e) {
                const msg = String((e as Error)?.message ?? e);
                const safety = isSafetyStop(null, msg);
                const isBudget = (e as Error)?.name === 'BudgetExceededError' || /^budget:/i.test(msg);
                const mayBilled = !safety && !isBudget && compatMayHaveBilled(e);
                const errSent = (e as { sent?: AnswerRow['sent'] })?.sent;
                row = {
                  question_id: q.id,
                  conversation: q.conversation,
                  category: q.category,
                  arm,
                  reader,
                  outcome: safety ? 'safety_stop' : isBudget ? 'budget_not_run' : mayBilled ? 'may_have_billed' : 'reader_error',
                  safety_stop: safety,
                  text: '',
                  finish: null,
                  response_model: null,
                  usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
                  usd: 0,
                  latency_ms: Math.round(performance.now() - t0),
                  context_sha256: ctx.context_sha256,
                  delivered_prompt_tokens: deliveredPromptTokens,
                  ...(errSent ? { sent: errSent } : {}),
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

export async function cmdJudge(argv: readonly string[], out: string) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const readers = (flag(argv, '--readers') ?? campaign.readers.join(',')).split(',').filter(Boolean);
  for (const r of readers) judgeForReader(r, campaign);
  const pilot = hasFlag(argv, '--pilot');
  const auth = parsePaidAuth(argv, 'judge');
  const concurrency = parsePositiveInt(flag(argv, '--concurrency'), 6, '--concurrency');
  const ledgerPath = ledgerPaths(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite')).ledger;
  attestCampaignPreregistration(campaign);
  if (pilot) assertLivePreflightGate(out, campaign, auth.paidWindow, ledgerPath);
  else assertCountedLaunchGates(out, campaign, auth.paidWindow, ledgerPath);

  const questionsPath = join(out, pilot ? 'pilot-questions.json' : 'questions.json');
  const questions = JSON.parse(readFileSync(questionsPath, 'utf8')) as MemoryQuestion[];
  if (pilot) assertValidPilotQuestions(questions, campaign, questionsPath);
  else if (campaign.requireLaunchGatesBeforeCounted) assertFrozenQuestionSelection(questions);
  const qById = new Map(questions.map(q => [q.id, q]));
  const instrument = instrumentFor('locomo');

  const ansBase = pilot ? join(out, 'pilot', 'answers') : join(out, 'answers');
  const jdgBase = pilot ? join(out, 'pilot', 'judgments') : join(out, 'judgments');

  const { run, guard } = startPaidRun(`e6-locomo-judge${pilot ? '-pilot' : ''}:${auth.paidWindow}`, {
    ledgerPath,
    budgetUsd: auth.budgetUsd,
    programCapUsd: auth.programCapUsd,
    estimateUsd: null,
    log: l => console.log(`[judge] ${l}`),
  });

  const chatClient = new ChatClient(join(out, pilot ? 'pilot-judge-cache' : 'judge-cache'), attempt => 2000 * 2 ** attempt, undefined, { holdMayHaveBilled: true });

  try {
    const arms = campaignArms(campaign);
    for (const reader of readers) {
      const judge = judgeForReader(reader, campaign);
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
          if (!ans || !needsJudgment(ans, prev, { requireDigest: campaign.requireJudgmentAnswerDigest })) continue;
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
            answer_sha256: null,
            error: `answer outcome=${ans.outcome}`,
          } satisfies JudgmentRow);
          done++;
          return;
        }
        const ansDigest = judgedAnswerDigest({ text: ans.text, context_sha256: ans.context_sha256 });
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
          answer_sha256: ansDigest,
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

export async function cmdPanelExport(argv: readonly string[], out: string, expectedSelection: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection()) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const perJudge = parsePositiveInt(flag(argv, '--per-judge'), 120, '--per-judge');
  if (campaign.exactPanelDraws && perJudge !== campaign.exactPanelDraws) {
    throw new Error(`campaign ${campaign.id} requires exact --per-judge=${campaign.exactPanelDraws}, got ${perJudge}`);
  }
  const seed = Number(flag(argv, '--seed') ?? campaign.defaultSeed);
  if (!Number.isSafeInteger(seed)) throw new Error(`--seed must be an integer, got ${flag(argv, '--seed')}`);
  if (campaign.lockDefaultSeed && seed !== campaign.defaultSeed) {
    throw new Error(`campaign ${campaign.id} locks panel draw seed to ${campaign.defaultSeed} (got ${seed}); change only by dated amendment`);
  }
  const chunkSize = parsePositiveInt(flag(argv, '--chunk-size'), 30, '--chunk-size');

  const questions = JSON.parse(readFileSync(join(out, 'questions.json'), 'utf8')) as MemoryQuestion[];
  const qById = new Map(questions.map(q => [q.id, q]));

  const judgeGroups = judgeGroupsForCampaign(campaign);
  const campaignArmsList = campaignArms(campaign);

  const summary: Record<string, unknown> = {};
  for (const grp of judgeGroups) {
    const jRows = latestBy(
      readJsonl<JudgmentRow>(join(out, 'judgments', `${slug(grp.judge)}.ndjson`)).filter(
        r => r.judge === grp.judge && grp.readers.includes(r.reader),
      ),
      r => `${r.arm}|${r.reader}|${r.question_id}`,
    );
    const ansMap = new Map<string, AnswerRow>();
    for (const rd of grp.readers) {
      for (const arm of campaignArmsList) {
        for (const a of readJsonl<AnswerRow>(join(out, 'answers', arm, `${slug(rd)}.ndjson`))) {
          ansMap.set(`${arm}|${rd}|${a.question_id}`, a);
        }
      }
    }

    assertCompleteJudgmentPool({
      campaign,
      judge: grp.judge,
      readers: grp.readers,
      questions,
      ansMap,
      jRows,
      expectedSelection,
    });
    const judgmentPoolSha = computeJudgmentPoolSha256({
      campaignId: campaign.id,
      judge: grp.judge,
      readers: grp.readers,
      arms: campaignArmsList,
      questions,
      ansMap,
      jRows,
    });

    const qIds = new Set(questions.map(q => q.id));
    const pool = [...jRows.values()].filter(
      r => r.outcome === 'scored' && r.verdict !== null && grp.readers.includes(r.reader) && qIds.has(r.question_id),
    );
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

    const arms = campaignArmsList;
    const perArm = Math.floor(perJudge / arms.length);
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
    assertPanelCompleteness(
      campaign,
      chosen.length,
      Object.fromEntries(arms.map(a => [a, chosen.filter(r => r.arm === a).length])),
      new Set(chosen.map(r => r.reader)),
      grp.readers,
      new Set(chosen.map(r => `${r.arm}|${r.reader}|${r.question_id}`)).size,
    );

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
      const item: PanelItem = {
        id,
        question: `[${q.category}${q.abstention ? ' / adversarial unanswerable' : ''}] ${q.question}`,
        reference: q.answer ?? '',
        answer: ans.text,
      };
      items.push(item);
      metas.push({
        id,
        question_id: r.question_id,
        conversation: r.conversation,
        category: r.category,
        arm: r.arm,
        reader: r.reader,
        judge: grp.judge,
        judge_verdict: r.verdict!,
        item_sha256: panelItemHash(item),
      });
    });

    const panelOpts = panelOptionsFor(grp.judge, campaign);
    const voters = panelFor(grp.judge, 'family', panelOpts);
    const exportSha = sha256(JSON.stringify({
      judge: grp.judge,
      seed,
      voters: voters.map(v => v.model),
      judgment_pool_sha256: judgmentPoolSha,
      items: metas.map(m => [m.id, m.item_sha256]),
    }));
    const manifestPath = join(panelDir, 'manifest.json');
    const existingVotes = existsSync(panelDir)
      ? readdirSync(panelDir).sort().filter(f => /^votes-.*\.jsonl$/.test(f))
      : [];
    if (existingVotes.length > 0) {
      const prevSha = existsSync(manifestPath)
        ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { export_sha256?: string }).export_sha256
        : null;
      if (prevSha !== exportSha) {
        throw new Error(`refusing to overwrite ${panelDir} with changed export while vote files exist (${existingVotes.join(', ')}); use a fresh output directory`);
      }
    }

    writeFileSync(join(panelDir, 'items.jsonl'), items.map(x => JSON.stringify(x)).join('\n') + '\n');
    writeFileSync(join(panelDir, 'meta.jsonl'), metas.map(x => JSON.stringify(x)).join('\n') + '\n');
    writeFileSync(manifestPath, JSON.stringify({
      schema: 'e6-locomo-panel-manifest/v1',
      judge: grp.judge,
      seed,
      voters: voters.map(v => v.model),
      judgment_pool_sha256: judgmentPoolSha,
      export_sha256: exportSha,
    }, null, 2) + '\n');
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
  const campaign = resolveCampaignForOutDir(argv, out);
  const judge = flag(argv, '--judge');
  if (!judge) throw new Error('--judge <provider:model> is required');
  const allowedJudges = requiredJudgesForCampaign(campaign);
  if (!allowedJudges.includes(judge)) {
    throw new Error(`judge ${judge} is not a preregistered judge for campaign ${campaign.id} (expected: ${allowedJudges.join(', ')})`);
  }
  const auth = parsePaidAuth(argv, 'panel-label', { allowKeylessUpstream: true });
  const retryMayHaveBilled = hasFlag(argv, '--retry-may-have-billed');
  const concurrency = parsePositiveInt(flag(argv, '--concurrency'), 4, '--concurrency');
  const seed = Number(flag(argv, '--seed') ?? campaign.defaultSeed);
  if (!Number.isSafeInteger(seed)) throw new Error(`--seed must be an integer, got ${flag(argv, '--seed')}`);
  if (campaign.lockDefaultSeed && seed !== campaign.defaultSeed) {
    throw new Error(`campaign ${campaign.id} locks panel seed to ${campaign.defaultSeed} (got ${seed})`);
  }
  const ledgerPath = ledgerPaths(flag(argv, '--budget-ledger') ?? join(out, 'ledger.sqlite')).ledger;
  if (auth.keylessUpstream === null) {
    attestCampaignPreregistration(campaign);
    assertCountedLaunchGates(out, campaign, auth.paidWindow, ledgerPath);
  }

  const panelDir = join(out, 'panel', slug(judge));
  const itemsPath = join(panelDir, 'items.jsonl');
  const items = readJsonl<PanelItem>(itemsPath);
  if (items.length === 0) {
    throw new Error(`missing or empty panel items at ${itemsPath}; run panel-export first`);
  }
  const expectedHashes = new Map(items.map(it => [it.id, panelItemHash(it)]));
  const voters = panelFor(judge, 'family', panelOptionsFor(judge, campaign));
  const apiVoters = voters.filter(v => v.family === 'openai' || v.family === 'anthropic' || v.family === 'google');

  const paid = auth.keylessUpstream === null
    ? startPaidRun(`e6-locomo-panel-${slug(judge)}:${auth.paidWindow}`, {
        ledgerPath,
        budgetUsd: auth.budgetUsd,
        programCapUsd: auth.programCapUsd,
        estimateUsd: null,
        log: l => console.log(`[panel-label] ${l}`),
      })
    : null;

  try {
    for (const v of apiVoters) {
      const vPath = join(panelDir, auth.keylessUpstream ? `votes-${slug(v.model)}.keyless.jsonl` : `votes-${slug(v.model)}.jsonl`);
      const existing = completedPanelVoteIds(
        readJsonl<{ id: string; error?: string; item_sha256?: string; may_have_billed?: boolean }>(vPath),
        { expectedHashes, retryMayHaveBilled },
      );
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
        const itemHash = expectedHashes.get(item.id)!;
        let text = '';
        let error: string | undefined;
        let mayHaveBilled = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const req = route(v, prompt, auth.keylessUpstream);
            const res = await fetch(req.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...req.headers },
              body: JSON.stringify(req.body),
              signal: AbortSignal.timeout(180_000),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
              error = `HTTP ${res.status}: ${JSON.stringify(json).slice(0, 300)}`;
              if (res.status === 504) {
                mayHaveBilled = true;
                break;
              }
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
            if (compatMayHaveBilled(e)) {
              mayHaveBilled = true;
              break;
            }
            await new Promise(r => setTimeout(r, 2000 * 2 ** attempt));
          }
        }
        appendJsonl(vPath, {
          id: item.id,
          model: v.model,
          item_sha256: itemHash,
          text,
          ...(error ? { error } : {}),
          ...(mayHaveBilled ? { may_have_billed: true } : {}),
        });
        done++;
        if (done % 30 === 0 || done === todo.length) console.log(`[panel-label] ${v.model}: ${done}/${todo.length}`);
      });
    }
  } finally {
    if (paid) {
      paid.guard.uninstall();
      closeRun(ledgerPath, paid.run.runId);
    }
  }
  if (paid) {
    console.log('[panel-label] ledger:', JSON.stringify(ledgerStatus({ ledgerPath, runId: paid.run.runId })));
  }
}

export function cmdPanelCheck(argv: readonly string[], out: string, expectedSelection: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection()) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const judge = flag(argv, '--judge');
  if (!judge) throw new Error('--judge <provider:model> is required');
  const allowedJudges = requiredJudgesForCampaign(campaign);
  if (!allowedJudges.includes(judge)) {
    throw new Error(`judge ${judge} is not a preregistered judge for campaign ${campaign.id} (expected: ${allowedJudges.join(', ')})`);
  }
  const panelDir = join(out, 'panel', slug(judge));
  const items = readJsonl<PanelItem>(join(panelDir, 'items.jsonl'));
  const metas = readJsonl<BlindPanelMeta>(join(panelDir, 'meta.jsonl'));
  const metaById = new Map(metas.map(m => [m.id, m]));
  const grpForJudge = judgeGroupsForCampaign(campaign).find(g => g.judge === judge);
  const campaignArmsList = campaignArms(campaign);
  assertPanelCompleteness(
    campaign,
    items.length,
    Object.fromEntries(campaignArmsList.map(a => [a, metas.filter(m => m.arm === a).length])),
    new Set(metas.map(m => m.reader)),
    grpForJudge?.readers ?? campaign.readers,
    new Set(items.map(i => i.id)).size,
  );
  const panelOpts = panelOptionsFor(judge, campaign);
  const voters: PanelMember[] = panelFor(judge, 'family', panelOpts);

  const expectedHashes = new Map(items.map(it => [it.id, panelItemHash(it)]));
  const manifestPath = join(panelDir, 'manifest.json');
  const hasManifest = existsSync(manifestPath);
  const manifest = hasManifest
    ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        judge?: string;
        export_sha256?: string;
        judgment_pool_sha256?: string;
      })
    : null;
  if (campaign.exactPanelDraws && (!manifest || !manifest.judgment_pool_sha256)) {
    throw new Error(`missing manifest.json or judgment_pool_sha256 binding in ${panelDir}; re-run panel-export on the complete judgment pool`);
  }
  let verifiedJudgmentPoolSha: string | undefined;
  if (manifest?.judgment_pool_sha256) {
    const questions = JSON.parse(readFileSync(join(out, 'questions.json'), 'utf8')) as MemoryQuestion[];
    const readersForJudge = grpForJudge?.readers ?? campaign.readers;
    const jRows = latestBy(
      readJsonl<JudgmentRow>(join(out, 'judgments', `${slug(judge)}.ndjson`)).filter(
        r => r.judge === judge && readersForJudge.includes(r.reader),
      ),
      r => `${r.arm}|${r.reader}|${r.question_id}`,
    );
    const ansMap = new Map<string, AnswerRow>();
    for (const rd of readersForJudge) {
      for (const arm of campaignArmsList) {
        for (const a of readJsonl<AnswerRow>(join(out, 'answers', arm, `${slug(rd)}.ndjson`))) {
          ansMap.set(`${arm}|${rd}|${a.question_id}`, a);
        }
      }
    }
    assertCompleteJudgmentPool({
      campaign,
      judge,
      readers: readersForJudge,
      questions,
      ansMap,
      jRows,
      expectedSelection,
    });
    const currentPoolSha = computeJudgmentPoolSha256({
      campaignId: campaign.id,
      judge,
      readers: readersForJudge,
      arms: campaignArmsList,
      questions,
      ansMap,
      jRows,
    });
    if (currentPoolSha !== manifest.judgment_pool_sha256) {
      throw new Error(
        `panel export in ${panelDir} is bound to stale judgment_pool_sha256 ${manifest.judgment_pool_sha256}, but current final judgment pool is ${currentPoolSha}; re-run panel-export`,
      );
    }
    for (const m of metas) {
      const latestJ = jRows.get(`${m.arm}|${m.reader}|${m.question_id}`);
      if (!latestJ || latestJ.verdict !== m.judge_verdict) {
        throw new Error(`panel meta ${m.id} verdict does not match current final judgment for ${m.arm}/${m.reader}/${m.question_id}`);
      }
    }
    if (manifest.export_sha256) {
      const manifestSeed = (manifest as { seed?: number }).seed;
      const expectedExportSha = sha256(JSON.stringify({
        judge,
        seed: manifestSeed,
        voters: voters.map(v => v.model),
        judgment_pool_sha256: currentPoolSha,
        items: metas.map(m => [m.id, expectedHashes.get(m.id)]),
      }));
      if (expectedExportSha !== manifest.export_sha256) {
        throw new Error(`panel export digest mismatch in ${panelDir}: manifest has ${manifest.export_sha256}, recomputed ${expectedExportSha}`);
      }
    }
    verifiedJudgmentPoolSha = currentPoolSha;
  }
  const requireHash = hasManifest;
  const votesByVoter = new Map<string, Map<string, { text?: string; label?: string; reason?: string; error?: string; item_sha256?: string }>>();
  for (const v of voters) {
    const vPath = join(panelDir, `votes-${slug(v.model)}.jsonl`);
    if (!existsSync(vPath)) throw new Error(`missing voter file ${vPath}`);
    const map = new Map<string, { text?: string; label?: string; reason?: string; error?: string; item_sha256?: string }>();
    for (const row of readJsonl<{ id: string; text?: string; label?: string; reason?: string; error?: string; item_sha256?: string }>(vPath)) {
      const expected = expectedHashes.get(row.id);
      if (row.item_sha256 !== undefined && expected !== undefined && row.item_sha256 !== expected) {
        throw new Error(`stale vote digest mismatch for ${v.model} ${row.id}: expected ${expected}, got ${row.item_sha256}`);
      }
      if (requireHash && row.item_sha256 === undefined) {
        throw new Error(`unhashed vote row for ${v.model} ${row.id} under manifest-bound export`);
      }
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
  for (const arm of campaignArmsList) {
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
    ...(manifest?.export_sha256 ? { export_sha256: manifest.export_sha256 } : {}),
    ...(verifiedJudgmentPoolSha ? { judgment_pool_sha256: verifiedJudgmentPoolSha } : {}),
    disclosure: PANEL_DISCLOSURE,
    check,
    per_arm: perArm,
  };
  writeFileSync(join(panelDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (!check.passes) {
    throw new Error(`R138 panel check failed for ${judge}: ${JSON.stringify(check.failures ?? check)}`);
  }
}

export const V060829_BASELINE_JUDGMENTS_PATH = resolve(
  import.meta.dir,
  '..',
  '..',
  'docs',
  'benchmarks',
  '2026-12-09-locomo10-date-repack-v060829',
  'records',
  'judgments.jsonl',
);
export const V060829_BASELINE_GBRAIN_ARM = 'gbrain-v060829-date-repack' as const;
export const V060829_BASELINE_JUDGMENTS_SHA256 = '991bfd44f0cd115846fe6c5a3e2551be82e4e578d8a5336cf498bcadb30a9126';

export interface PairedDeltaSummary {
  arm_a: string;
  arm_b: string;
  n_pairs: number;
  n_clusters: number;
  arm_a_acc: number;
  arm_b_acc: number;
  paste_acc?: number;
  gbrain_acc?: number;
  delta: number;
  ci95: [number, number] | null;
  p_two_sided_sign_flip: number;
  p_method: string;
  b_only: number;
  a_only: number;
  gbrain_only?: number;
  paste_only?: number;
  mcnemar_exact_p: number;
  n_readers?: number;
  by_category?: Record<string, PairedDeltaSummary>;
}

function summarizePairedItems(
  armA: string,
  armB: string,
  pairs: readonly PairedItem[],
  seed: number,
  opts: { includePasteAliases?: boolean; nReaders?: number } = {},
): PairedDeltaSummary | null {
  if (!pairs.length) return null;
  let bOnly = 0;
  let aOnly = 0;
  for (const p of pairs) {
    if (p.b === 1 && p.a === 0) bOnly++;
    else if (p.b === 0 && p.a === 1) aOnly++;
  }
  const delta = clusteredPairedDelta(pairs, { draws: 10_000, seed });
  return {
    arm_a: armA,
    arm_b: armB,
    ...(opts.nReaders !== undefined ? { n_readers: opts.nReaders } : {}),
    n_pairs: delta.n_pairs,
    n_clusters: delta.n_clusters,
    arm_a_acc: delta.mean_a,
    arm_b_acc: delta.mean_b,
    ...(opts.includePasteAliases ? { paste_acc: delta.mean_a, gbrain_acc: delta.mean_b } : {}),
    delta: delta.delta,
    ci95: delta.ci95,
    p_two_sided_sign_flip: delta.p_two_sided,
    p_method: delta.p_method,
    b_only: bOnly,
    a_only: aOnly,
    ...(opts.includePasteAliases ? { gbrain_only: bOnly, paste_only: aOnly } : {}),
    mcnemar_exact_p: exactMcNemar(bOnly, aOnly),
  };
}

function summarizePairedByCategory(
  armA: string,
  armB: string,
  pairsByCat: ReadonlyMap<string, PairedItem[]>,
  seed: number,
  opts: { includePasteAliases?: boolean; nReaders?: number } = {},
): Record<string, PairedDeltaSummary> {
  const out: Record<string, PairedDeltaSummary> = {};
  for (const cat of [...pairsByCat.keys()].sort()) {
    const summary = summarizePairedItems(armA, armB, pairsByCat.get(cat)!, seed, opts);
    if (summary) out[cat] = summary;
  }
  return out;
}

export function computeBaselineComparison(input: {
  campaign: CampaignConfig;
  questions: readonly Pick<MemoryQuestion, 'id' | 'conversation' | 'category'>[];
  verifiedCurrentScore: (arm: ArmName, reader: string, qid: string) => number | null;
  baselinePath: string;
  baselineGbrainArm?: string;
  expectedSha256?: string;
}): {
  baseline_path: string;
  baseline_judgments_sha256: string;
  baseline_gbrain_arm: string;
  per_reader: Record<string, Record<string, PairedDeltaSummary | null>>;
  pooled: Record<string, PairedDeltaSummary | null>;
} {
  if (!existsSync(input.baselinePath)) {
    throw new Error(`baseline judgments file not found: ${input.baselinePath}`);
  }
  const baselineRaw = readFileSync(input.baselinePath, 'utf8');
  const baselineSha = sha256(baselineRaw);
  if (input.expectedSha256 && baselineSha !== input.expectedSha256) {
    throw new Error(
      `baseline judgments SHA-256 mismatch for ${input.baselinePath}: expected ${input.expectedSha256}, got ${baselineSha}`,
    );
  }
  const baselineGbrainArm = input.baselineGbrainArm ?? V060829_BASELINE_GBRAIN_ARM;
  const specs: Array<{ id: string; baselineArm: string; currentArm: ArmName }> = [
    { id: `${input.campaign.gbrainArm}_minus_v060829_5k`, baselineArm: baselineGbrainArm, currentArm: input.campaign.gbrainArm },
  ];
  if (input.campaign.gbrainArms.some(a => a.arm === 'gbrain_12k')) {
    specs.push({ id: 'gbrain_12k_minus_v060829_5k', baselineArm: baselineGbrainArm, currentArm: 'gbrain_12k' });
  }
  specs.push({
    id: 'paste_stability_v060835_minus_v060829',
    baselineArm: 'whole-conversation-paste',
    currentArm: 'whole-conversation-paste',
  });

  const requiredReaders = new Set<string>(input.campaign.readers);
  const requiredBaselineArms = new Set<string>(specs.map(s => s.baselineArm));
  const baselineByKey = new Map<string, number>();
  for (const line of baselineRaw.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as {
      arm?: string;
      reader?: string;
      question_id?: string;
      judge?: string;
      outcome?: string;
      score?: number | null;
    };
    if (!row.arm || !row.reader || !row.question_id) {
      throw new Error(`baseline judgments file ${input.baselinePath} contains malformed row missing arm/reader/question_id`);
    }
    if (!requiredReaders.has(row.reader) || !requiredBaselineArms.has(row.arm)) continue;
    if (row.outcome !== 'scored' || typeof row.score !== 'number') {
      throw new Error(
        `baseline judgments file ${input.baselinePath} has non-scored row for ${row.arm}|${row.reader}|${row.question_id} (outcome=${row.outcome ?? 'missing'})`,
      );
    }
    const expectedJudge = judgeForReader(row.reader, input.campaign);
    if (row.judge !== expectedJudge) {
      throw new Error(
        `baseline judgments judge mismatch for ${row.arm}|${row.reader}|${row.question_id}: expected ${expectedJudge}, got ${row.judge ?? 'missing'}`,
      );
    }
    const key = `${row.arm}|${row.reader}|${row.question_id}`;
    if (baselineByKey.has(key)) {
      throw new Error(`baseline judgments file ${input.baselinePath} has duplicate key ${key}`);
    }
    baselineByKey.set(key, row.score >= 0.5 ? 1 : 0);
  }

  const pooledPairs = new Map<string, PairedItem[]>(specs.map(s => [s.id, []]));
  const pooledByCat = new Map<string, Map<string, PairedItem[]>>(specs.map(s => [s.id, new Map()]));
  const perReader: Record<string, Record<string, PairedDeltaSummary | null>> = {};

  for (const reader of input.campaign.readers) {
    perReader[reader] = {};
    for (const s of specs) {
      const pairs: PairedItem[] = [];
      const byCat = new Map<string, PairedItem[]>();
      const pBucket = pooledPairs.get(s.id)!;
      const pCatBucket = pooledByCat.get(s.id)!;
      for (const q of input.questions) {
        const a = baselineByKey.get(`${s.baselineArm}|${reader}|${q.id}`);
        const cur = input.verifiedCurrentScore(s.currentArm, reader, q.id);
        if (cur === null) continue;
        if (a === undefined) {
          throw new Error(
            `baseline judgments file ${input.baselinePath} is missing required pair ${s.baselineArm}|${reader}|${q.id} (incomplete baseline coverage)`,
          );
        }
        const b = cur >= 0.5 ? 1 : 0;
        const item: PairedItem = { id: q.id, cluster: q.conversation, a, b };
        pairs.push(item);
        const catList = byCat.get(q.category) ?? [];
        catList.push(item);
        byCat.set(q.category, catList);

        const pItem: PairedItem = { id: `${reader}|${q.id}`, cluster: q.conversation, a, b };
        pBucket.push(pItem);
        const pCatList = pCatBucket.get(q.category) ?? [];
        pCatList.push(pItem);
        pCatBucket.set(q.category, pCatList);
      }
      const overall = summarizePairedItems(s.baselineArm, s.currentArm, pairs, input.campaign.defaultSeed);
      perReader[reader]![s.id] = overall
        ? { ...overall, by_category: summarizePairedByCategory(s.baselineArm, s.currentArm, byCat, input.campaign.defaultSeed) }
        : null;
    }
  }

  const pooled: Record<string, PairedDeltaSummary | null> = {};
  for (const s of specs) {
    const overall = summarizePairedItems(s.baselineArm, s.currentArm, pooledPairs.get(s.id)!, input.campaign.defaultSeed, {
      nReaders: input.campaign.readers.length,
    });
    pooled[s.id] = overall
      ? {
          ...overall,
          by_category: summarizePairedByCategory(s.baselineArm, s.currentArm, pooledByCat.get(s.id)!, input.campaign.defaultSeed, {
            nReaders: input.campaign.readers.length,
          }),
        }
      : null;
  }

  const repoRoot = resolve(import.meta.dir, '..', '..');
  const relBaseline = relative(repoRoot, resolve(input.baselinePath));
  const displayBaselinePath = relBaseline && !relBaseline.startsWith('..') && !relBaseline.startsWith('/') ? relBaseline : input.baselinePath;
  return {
    baseline_path: displayBaselinePath,
    baseline_judgments_sha256: baselineSha,
    baseline_gbrain_arm: baselineGbrainArm,
    per_reader: perReader,
    pooled,
  };
}

export function cmdAnalyze(argv: readonly string[], out: string, expectedSelection: readonly FrozenLocomoSelectionEntry[] = loadFrozenLocomoSelection()) {
  const campaign = resolveCampaignForOutDir(argv, out);
  const allowPartial = hasFlag(argv, '--allow-partial');
  const questions = JSON.parse(readFileSync(join(out, 'questions.json'), 'utf8')) as MemoryQuestion[];
  const retrievals = readJsonl<RetrievalRow>(join(out, 'retrievals.ndjson'));
  const retrieveReceipt = existsSync(join(out, 'retrieve-receipt.json'))
    ? JSON.parse(readFileSync(join(out, 'retrieve-receipt.json'), 'utf8'))
    : null;
  const analysisDateRepack = resolveAnalysisDateRepack(retrievals, retrieveReceipt);
  if (campaign.dateRepackRequired && !analysisDateRepack) {
    throw new Error(`campaign ${campaign.id} requires date_repack=true retrieval rows`);
  }

  const arms = campaignArms(campaign);
  const uniqueRetrievalMap = latestBy(retrievals, r => r.question_id);
  const expectedRetrievalRows = questions.map(q => uniqueRetrievalMap.get(q.id)).filter((r): r is RetrievalRow => Boolean(r));
  const answerableR = expectedRetrievalRows.filter(r => r.recall_all_5 !== null);
  const contextsByArm = new Map<ArmName, Map<string, ContextRow>>();
  const armTokenBudgets: Record<string, ArmDeliveredTokenStats> = {};
  for (const spec of campaign.gbrainArms) {
    const map = latestBy(readJsonl<ContextRow>(join(out, spec.contextsFile)), c => c.question_id);
    contextsByArm.set(spec.arm, map);
    const scoped = questions.map(q => map.get(q.id)).filter((c): c is ContextRow => Boolean(c));
    armTokenBudgets[spec.arm] = summarizeArmContexts(spec.arm, spec.budgetTokens, spec.budgetUnit, scoped, campaign.readers);
  }
  const pasteCtxMap = latestBy(readJsonl<ContextRow>(join(out, 'paste-contexts.ndjson')), c => c.question_id);
  contextsByArm.set('whole-conversation-paste', pasteCtxMap);
  const scopedPasteCtx = questions.map(q => pasteCtxMap.get(q.id)).filter((c): c is ContextRow => Boolean(c));
  armTokenBudgets['whole-conversation-paste'] = summarizeArmContexts('whole-conversation-paste', null, 'unbounded', scopedPasteCtx, campaign.readers);

  const retrievalSummary = {
    questions: expectedRetrievalRows.length,
    answerable: answerableR.length,
    recall_all_5: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_all_5!, 0) / answerableR.length : null,
    recall_any_5: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_any_5!, 0) / answerableR.length : null,
    recall_all_10: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_all_10!, 0) / answerableR.length : null,
    recall_any_10: answerableR.length ? answerableR.reduce((s, r) => s + r.recall_any_10!, 0) / answerableR.length : null,
    avg_packed_tokens: expectedRetrievalRows.length ? expectedRetrievalRows.reduce((s, r) => s + r.packed_tokens, 0) / expectedRetrievalRows.length : null,
    retrieve_usd: retrieveReceipt?.cumulative_retrieve_usd ?? retrieveReceipt?.ledger_status?.run?.committed_usd ?? null,
    arm_token_stats: retrieveReceipt?.arm_token_stats ?? armTokenBudgets,
  };

  const judgmentsByKey = new Map<string, JudgmentRow>();
  const requiredJudges = requiredJudgesForCampaign(campaign);
  for (const j of requiredJudges) {
    for (const r of readJsonl<JudgmentRow>(join(out, 'judgments', `${slug(j)}.ndjson`))) {
      if (r.judge !== j || !campaign.judgeForReader[r.reader] || campaign.judgeForReader[r.reader] !== j) continue;
      judgmentsByKey.set(`${r.arm}|${r.reader}|${r.question_id}`, r);
    }
  }

  const comparisonDefs: Array<{ id: string; armA: ArmName; armB: ArmName }> = [
    ...campaign.gbrainArms.map(spec => ({
      id: `${spec.arm}_minus_paste`,
      armA: 'whole-conversation-paste' as ArmName,
      armB: spec.arm as ArmName,
    })),
  ];
  if (campaign.gbrainArms.some(s => s.arm === 'gbrain_5k') && campaign.gbrainArms.some(s => s.arm === 'gbrain_12k')) {
    comparisonDefs.push({ id: 'gbrain_12k_minus_gbrain_5k', armA: 'gbrain_5k', armB: 'gbrain_12k' });
  }
  const pooledComparisonsRaw = new Map<
    string,
    { pairs: PairedItem[]; pairsByCat: Map<string, PairedItem[]>; aCorrect: number; bCorrect: number; bOnly: number; aOnly: number }
  >(
    comparisonDefs.map(d => [d.id, { pairs: [], pairsByCat: new Map(), aCorrect: 0, bCorrect: 0, bOnly: 0, aOnly: 0 }]),
  );

  const perReader: Record<string, unknown> = {};
  const armCoverage: Array<{ reader: string; arm: ArmName; accounted: number; readerErrors: number; judgeErrors: number }> = [];
  const particleProvenanceMissing: string[] = [];
  const contextConsistencyFailures: string[] = [];
  if (campaign.requireJudgmentAnswerDigest) {
    const gbrainCtxMap = new Map<GbrainArmName, Map<string, ContextRow>>();
    for (const spec of campaign.gbrainArms) {
      gbrainCtxMap.set(spec.arm, contextsByArm.get(spec.arm) ?? new Map());
    }
    try {
      assertConsistentArmContexts(campaign, questions, uniqueRetrievalMap, gbrainCtxMap);
    } catch (e) {
      contextConsistencyFailures.push(String((e as Error)?.message ?? e));
    }
    const pasteCtx = contextsByArm.get('whole-conversation-paste') ?? new Map<string, ContextRow>();
    for (const q of questions) {
      if (!pasteCtx.has(q.id)) {
        contextConsistencyFailures.push(`missing whole-conversation-paste context row for ${q.id}`);
        break;
      }
    }
  }
  const pooledPairs: PairedItem[] = [];
  let pooledGbrainCorrect = 0, pooledPasteCorrect = 0, pooledN = 0;
  const verifiedScoresByKey = new Map<string, number>();

  for (const reader of campaign.readers) {
    const judge = judgeForReader(reader, campaign);
    const armStats: Record<string, unknown> = {};
    const ansByArm: Record<string, Map<string, AnswerRow>> = {};
    for (const arm of arms) {
      ansByArm[arm] = latestBy(readJsonl<AnswerRow>(join(out, 'answers', arm, `${slug(reader)}.ndjson`)), r => r.question_id);
    }

    for (const arm of arms) {
      let n = 0, scored = 0, correct = 0, safetyStops = 0, readerErrors = 0, judgeErrors = 0, advTotal = 0, advCorrect = 0, advTrap = 0;
      let totalUsd = 0, inputTok = 0, cacheReadTok = 0, cacheWriteTok = 0, outputTok = 0;
      let particleScoredWithWv = 0;
      let particleScoredWithNullWv = 0;
      let particleSafetyFullMeta = 0;
      let particleSafetySentOnly = 0;
      let particleMissingProv = 0;
      const particleWeightVersions = new Set<string>();
      const localPromptToks: number[] = [];
      const providerInputToks: number[] = [];
      const byCat: Record<string, { n: number; correct: number; accuracy: number }> = {};
      const gSpec = gbrainArmSpecFor(campaign, arm);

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
        const billedIn = a.usage.input + a.usage.cache_read + a.usage.cache_write;
        if (a.outcome === 'scored' && billedIn > 0) providerInputToks.push(billedIn);
        const ctxRow = contextsByArm.get(arm)?.get(q.id);
        const localTok = a.delivered_prompt_tokens ?? ctxRow?.reader_prompt_tokens?.[reader] ?? ctxRow?.approx_prompt_tokens ?? ctxRow?.tokens;
        if (typeof localTok === 'number' && Number.isFinite(localTok)) localPromptToks.push(localTok);
        if (campaign.requireJudgmentAnswerDigest) {
          if (!ctxRow) {
            contextConsistencyFailures.push(`missing context row for ${reader}/${arm}/${q.id}`);
          } else if (a.context_sha256 !== ctxRow.context_sha256) {
            contextConsistencyFailures.push(
              `stale answer context_sha256 for ${reader}/${arm}/${q.id} (answer=${a.context_sha256}, latest_context=${ctxRow.context_sha256})`,
            );
          }
        }
        if (a.safety_stop || a.outcome === 'safety_stop') {
          safetyStops++;
          if (campaign.requireJudgmentAnswerDigest && reader.startsWith('particle:')) {
            const kind = classifyParticleProvenance(a, { isSafetyStop: true });
            if (kind === 'missing') {
              particleMissingProv++;
              particleProvenanceMissing.push(`${reader}/${arm}/${q.id} (safety_stop)`);
            } else if (kind === 'safety_stop_sent_only') {
              particleSafetySentOnly++;
            } else {
              particleSafetyFullMeta++;
              if (kind === 'full_string_weight_version' && a.response_meta?.weight_version) {
                particleWeightVersions.add(a.response_meta.weight_version);
              }
            }
          }
          continue;
        }
        if (a.outcome !== 'scored') { readerErrors++; continue; }
        if (campaign.requireJudgmentAnswerDigest && reader.startsWith('particle:')) {
          const kind = classifyParticleProvenance(a, { isSafetyStop: false });
          if (kind === 'missing') {
            particleMissingProv++;
            particleProvenanceMissing.push(`${reader}/${arm}/${q.id}`);
          } else if (kind === 'full_string_weight_version') {
            particleScoredWithWv++;
            if (a.response_meta?.weight_version) particleWeightVersions.add(a.response_meta.weight_version);
          } else if (kind === 'full_null_weight_version') {
            particleScoredWithNullWv++;
          }
        }
        if (!j || j.outcome !== 'scored' || j.score === null) { judgeErrors++; continue; }
        if (typeof a.text === 'string' && (campaign.requireJudgmentAnswerDigest || j.answer_sha256 !== undefined)) {
          const expectedDigest = judgedAnswerDigest({ text: a.text, context_sha256: a.context_sha256 });
          if (j.answer_sha256 !== expectedDigest) { judgeErrors++; continue; }
        }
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
      const retrieveUsd = arm !== 'whole-conversation-paste' ? (retrievalSummary.retrieve_usd ?? 0) : 0;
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
        delivered_tokens: {
          configured_budget_tokens: gSpec ? gSpec.budgetTokens : null,
          configured_budget_unit: gSpec ? gSpec.budgetUnit : 'unbounded',
          local_prompt_tokens: summarizeTokenDistribution(localPromptToks),
          provider_input_tokens: summarizeTokenDistribution(providerInputToks),
        },
        ...(campaign.requireJudgmentAnswerDigest && reader.startsWith('particle:')
          ? {
              particle_provenance: {
                scored_with_weight_version: particleScoredWithWv,
                scored_with_null_weight_version: particleScoredWithNullWv,
                weight_versions: [...particleWeightVersions].sort(),
                safety_stop_with_response_meta: particleSafetyFullMeta,
                safety_stop_sent_only: particleSafetySentOnly,
                missing_provenance: particleMissingProv,
              },
            }
          : {}),
        adversarial: { n: advTotal, correct: advCorrect, accuracy: advTotal ? advCorrect / advTotal : null, qa_trap_count: advTrap, qa_trap_rate: advTotal ? advTrap / advTotal : null },
        by_category: byCat,
      };
      armCoverage.push({ reader, arm, accounted: n, readerErrors, judgeErrors });
    }

    const isVerifiedScored = (arm: ArmName, qid: string): (JudgmentRow & { score: number }) | null => {
      const a = ansByArm[arm]?.get(qid);
      const j = judgmentsByKey.get(`${arm}|${reader}|${qid}`);
      if (!a || a.safety_stop || a.outcome !== 'scored') return null;
      if (!j || j.outcome !== 'scored' || j.score === null) return null;
      if (typeof a.text === 'string' && (campaign.requireJudgmentAnswerDigest || j.answer_sha256 !== undefined)) {
        const expectedDigest = judgedAnswerDigest({ text: a.text, context_sha256: a.context_sha256 });
        if (j.answer_sha256 !== expectedDigest) return null;
      }
      return { ...j, score: j.score };
    };

    for (const arm of arms) {
      for (const q of questions) {
        const v = isVerifiedScored(arm, q.id);
        if (v) verifiedScoresByKey.set(`${arm}|${reader}|${q.id}`, v.score);
      }
    }

    const computePaired = (armA: ArmName, armB: ArmName, trackPooledKey?: string, trackLegacy?: boolean) => {
      const pairs: PairedItem[] = [];
      const pairsByCat = new Map<string, PairedItem[]>();
      for (const q of questions) {
        const jA = isVerifiedScored(armA, q.id);
        const jB = isVerifiedScored(armB, q.id);
        if (jB && jA) {
          const a = jA.score >= 0.5 ? 1 : 0;
          const b = jB.score >= 0.5 ? 1 : 0;
          const item: PairedItem = { id: q.id, cluster: q.conversation, a, b };
          pairs.push(item);
          const catList = pairsByCat.get(q.category) ?? [];
          catList.push(item);
          pairsByCat.set(q.category, catList);
          if (trackLegacy) {
            pooledPairs.push({ id: `${reader}|${q.id}`, cluster: q.conversation, a, b });
            pooledPasteCorrect += a;
            pooledGbrainCorrect += b;
            pooledN++;
          }
          if (trackPooledKey) {
            const bucket = pooledComparisonsRaw.get(trackPooledKey)!;
            const pItem: PairedItem = { id: `${reader}|${q.id}`, cluster: q.conversation, a, b };
            bucket.pairs.push(pItem);
            const pCatList = bucket.pairsByCat.get(q.category) ?? [];
            pCatList.push(pItem);
            bucket.pairsByCat.set(q.category, pCatList);
            bucket.aCorrect += a;
            bucket.bCorrect += b;
            if (b === 1 && a === 0) bucket.bOnly++;
            if (b === 0 && a === 1) bucket.aOnly++;
          }
        }
      }
      const isPasteComparison = armA === 'whole-conversation-paste';
      const overall = summarizePairedItems(armA, armB, pairs, campaign.defaultSeed, {
        includePasteAliases: isPasteComparison,
      });
      if (!overall) return null;
      return {
        ...overall,
        ...(campaign.gbrainArms.length > 1
          ? {
              by_category: summarizePairedByCategory(armA, armB, pairsByCat, campaign.defaultSeed, {
                includePasteAliases: isPasteComparison,
              }),
            }
          : {}),
      };
    };

    const pairedComparisons: Record<string, unknown> = {};
    let primaryPaired: Record<string, unknown> | null = null;
    for (const def of comparisonDefs) {
      const isPrimary = def.armA === 'whole-conversation-paste' && def.armB === campaign.gbrainArm;
      const res = computePaired(def.armA, def.armB, def.id, isPrimary);
      pairedComparisons[def.id] = res;
      if (isPrimary) primaryPaired = res;
    }

    perReader[reader] = {
      judge,
      arms: armStats,
      paired_gbrain_minus_paste: primaryPaired,
      ...(campaign.gbrainArms.length > 1 ? { paired_comparisons: pairedComparisons } : {}),
    };
  }

  const pooledDelta = pooledPairs.length ? clusteredPairedDelta(pooledPairs, { draws: 10_000, seed: campaign.defaultSeed }) : null;
  const panelReports: Record<string, { check?: { passes?: boolean }; judgment_pool_sha256?: string }> = {};
  for (const j of requiredJudges) {
    const p = join(out, 'panel', slug(j), 'report.json');
    if (existsSync(p)) panelReports[j] = JSON.parse(readFileSync(p, 'utf8'));
  }
  const allAnsMap = new Map<string, AnswerRow>();
  for (const reader of campaign.readers) {
    for (const arm of arms) {
      for (const a of readJsonl<AnswerRow>(join(out, 'answers', arm, `${slug(reader)}.ndjson`))) {
        allAnsMap.set(`${arm}|${reader}|${a.question_id}`, a);
      }
    }
  }
  const expectedJudgmentPoolSha: Record<string, string> = {};
  for (const grp of judgeGroupsForCampaign(campaign)) {
    const shouldBind = Boolean(campaign.requireLaunchGatesBeforeCounted || campaign.exactPanelDraws || panelReports[grp.judge]?.judgment_pool_sha256);
    if (!shouldBind) continue;
    expectedJudgmentPoolSha[grp.judge] = computeJudgmentPoolSha256({
      campaignId: campaign.id,
      judge: grp.judge,
      readers: grp.readers,
      arms,
      questions,
      ansMap: allAnsMap,
      jRows: judgmentsByKey,
    });
  }
  const questionSelectionCheck = checkFrozenQuestionSelection(questions, expectedSelection);
  const gate = validatePublicationGate({
    expectedQuestions: expectedSelection.length,
    questionSelectionCheck,
    armCoverage,
    panelReports,
    requiredJudges,
    ...(Object.keys(expectedJudgmentPoolSha).length > 0 ? { expectedJudgmentPoolSha } : {}),
    retrievalCheck: {
      receiptPresent: Boolean(retrieveReceipt),
      receiptCommitMatches: retrieveReceipt?.gbrain_commit === campaign.gbrainCommit,
      receiptVersionMatches: retrieveReceipt?.gbrain_version === campaign.gbrainVersion,
      uniqueQuestionIds: expectedRetrievalRows.length,
      deferredPages: expectedRetrievalRows.reduce((s, r) => s + (r.embedding_deferred_pages ?? 0), 0),
      rerankMissing: expectedRetrievalRows.filter(r => !r.rerank_present).length,
    },
    ...(campaign.requireJudgmentAnswerDigest
      ? { particleProvenanceMissing, contextConsistencyFailures }
      : {}),
  });
  if (!gate.passes && !allowPartial) {
    throw new Error(`publication gate failed (pass --allow-partial for diagnostic-only output): ${gate.reasons.join('; ')}`);
  }

  const pooledBlock = gate.passes && pooledDelta
    ? {
        n_readers: campaign.readers.length,
        n_pairs: pooledN,
        n_clusters: pooledDelta.n_clusters,
        paste_acc: pooledPasteCorrect / pooledN,
        gbrain_acc: pooledGbrainCorrect / pooledN,
        delta: pooledDelta.delta,
        ci95: pooledDelta.ci95,
        p_two_sided_sign_flip: pooledDelta.p_two_sided,
      }
    : null;

  const pooledComparisons: Record<string, unknown> = {};
  if (gate.passes && campaign.gbrainArms.length > 1) {
    for (const def of comparisonDefs) {
      const bucket = pooledComparisonsRaw.get(def.id)!;
      const overall = summarizePairedItems(def.armA, def.armB, bucket.pairs, campaign.defaultSeed, {
        nReaders: campaign.readers.length,
      });
      pooledComparisons[def.id] = overall
        ? {
            ...overall,
            by_category: summarizePairedByCategory(def.armA, def.armB, bucket.pairsByCat, campaign.defaultSeed, {
              nReaders: campaign.readers.length,
            }),
          }
        : null;
    }
  }

  const explicitBaselinePath = flag(argv, '--baseline-judgments');
  const skipBaseline = hasFlag(argv, '--no-baseline-judgments');
  const usingDefaultStepABaseline = !skipBaseline && !explicitBaselinePath && campaign.id === STEP_A_CAMPAIGN_ID;
  const baselinePath = !skipBaseline
    ? explicitBaselinePath
      ? resolve(explicitBaselinePath)
      : usingDefaultStepABaseline
        ? V060829_BASELINE_JUDGMENTS_PATH
        : null
    : null;
  if (explicitBaselinePath && !skipBaseline && !existsSync(resolve(explicitBaselinePath))) {
    throw new Error(`--baseline-judgments file not found: ${resolve(explicitBaselinePath)}`);
  }
  if (usingDefaultStepABaseline && !existsSync(V060829_BASELINE_JUDGMENTS_PATH)) {
    throw new Error(
      `required v0.60.829.0 baseline judgments file not found: ${V060829_BASELINE_JUDGMENTS_PATH} (pass --no-baseline-judgments to omit explicitly)`,
    );
  }
  const baselineComparison =
    gate.passes && baselinePath
      ? computeBaselineComparison({
          campaign,
          questions,
          verifiedCurrentScore: (arm, reader, qid) => verifiedScoresByKey.get(`${arm}|${reader}|${qid}`) ?? null,
          baselinePath,
          ...(campaign.id === STEP_A_CAMPAIGN_ID ? { expectedSha256: V060829_BASELINE_JUDGMENTS_SHA256 } : {}),
        })
      : null;

  const analysis = {
    schema: 'e6-locomo-analysis/v1',
    campaign: campaign.id,
    gbrain_arm: campaign.gbrainArm,
    arms,
    partial: !gate.passes,
    ...(analysisDateRepack ? { date_repack: true } : {}),
    publication_gate: gate,
    gbrain_commit: retrieveReceipt?.gbrain_commit ?? null,
    gbrain_version: retrieveReceipt?.gbrain_version ?? null,
    arm_token_budgets: armTokenBudgets,
    retrieval: retrievalSummary,
    per_reader: perReader,
    pooled_readers: pooledBlock,
    ...(campaign.gbrainArms.length > 1 ? { pooled_comparisons: gate.passes ? pooledComparisons : null } : {}),
    ...(baselinePath ? { baseline_comparison: baselineComparison } : {}),
    ...(campaign.id === LEGACY_CAMPAIGN_ID ? { pooled_4_readers: pooledBlock } : {}),
    panel_reports: panelReports,
  };
  writeFileSync(join(out, 'analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
  console.log(JSON.stringify(analysis, null, 2));
}

async function cmdPreflight(argv: readonly string[], outRaw: string | null) {
  if (argv.includes('--keyless-upstream') || argv.some(a => a.startsWith('--keyless-upstream='))) {
    throw new Error('preflight does not support --keyless-upstream; omit --live-keys for keyless selftest');
  }
  const resolvedOut = outRaw ? resolve(outRaw) : undefined;
  const explicitCampaign = parseCampaignFlag(argv);
  const hasManifest = resolvedOut ? existsSync(join(resolvedOut, 'manifest.json')) : false;
  const campaign = hasManifest
    ? resolveCampaignForOutDir(argv, resolvedOut!)
    : resolveCampaign(explicitCampaign ?? DATE_REPACK_CAMPAIGN_ID);
  const liveKeys = hasFlag(argv, '--live-keys');
  if (liveKeys && resolvedOut && !hasManifest) {
    throw new Error(
      `preflight --live-keys with --out requires a prepared directory (missing ${join(resolvedOut, 'manifest.json')}); run 'prepare --campaign ${campaign.id} --out ${resolvedOut}' first`,
    );
  }
  const auth = liveKeys ? parsePaidAuth(argv, 'preflight --live-keys') : null;
  const ledgerPath = liveKeys ? ledgerPaths(flag(argv, '--budget-ledger') ?? join(resolvedOut ?? '.', 'ledger.sqlite')).ledger : null;
  const allowExistingOut = hasFlag(argv, '--allow-existing-out') || hasManifest;
  const requireFreshOut = Boolean(resolvedOut) && (hasFlag(argv, '--require-empty-out') || !allowExistingOut);
  const gbrainSpec = flag(argv, '--gbrain') ?? null;
  const plantedFaults: PlantedFault[] = [];
  const validFaults = new Set<string>(PLANTED_FAULTS);
  for (let i = 0; i < argv.length; i++) {
    let rawFault: string | null = null;
    if (argv[i] === '--plant') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--plant requires a fault name');
      rawFault = next;
      i++;
    } else if (argv[i].startsWith('--plant=')) {
      rawFault = argv[i].slice('--plant='.length);
    }
    if (rawFault !== null) {
      if (!validFaults.has(rawFault)) {
        throw new Error(`unknown --plant fault ${JSON.stringify(rawFault)}; expected ${PLANTED_FAULTS.join(', ')}`);
      }
      plantedFaults.push(rawFault as PlantedFault);
    }
  }
  const receiptPath = resolvedOut ? join(resolvedOut, 'preflight-receipt.json') : null;
  let preflightBinding: PreflightLedgerBindingResult | null = null;
  if (liveKeys && resolvedOut && auth?.paidWindow && ledgerPath) {
    preflightBinding = assertAndRecordPreflightLedgerBinding(resolvedOut, campaign, auth.paidWindow, ledgerPath);
  }
  if (liveKeys && receiptPath && existsSync(receiptPath)) {
    rmSync(receiptPath, { force: true });
  }
  let budgetRunOpened = false;
  let report: CampaignPreflightReport;
  try {
    report = await runCampaignPreflight({
      campaign,
      out: resolvedOut,
      requireFreshOut,
      liveKeys,
      paidWindow: auth?.paidWindow ?? null,
      budgetAuth: liveKeys ? { ledgerPath: ledgerPath!, budgetUsd: auth!.budgetUsd, programCapUsd: auth!.programCapUsd } : null,
      gbrainSpec,
      plantedFaults,
      bindingVerified: Boolean(preflightBinding),
      onBudgetRunOpened: () => { budgetRunOpened = true; },
    });
  } catch (err) {
    if (!budgetRunOpened && preflightBinding && preflightBinding.created && !preflightBinding.hadPriorReceipt) {
      try { rmSync(preflightBinding.bindingPath, { force: true }); } catch { /* ignore cleanup errors */ }
    }
    throw err;
  }
  if (liveKeys && resolvedOut && receiptPath) {
    writeFileSync(
      receiptPath,
      JSON.stringify({
        schema: 'e6-locomo-preflight-receipt/v1',
        ok: true,
        mode: 'live',
        campaign: campaign.id,
        paid_window: auth!.paidWindow,
        preflight_run_id: report.preflight_run_id ?? null,
        budget_ledger_path: ledgerPath!,
        gbrain_commit: campaign.gbrainCommit,
        gbrain_version: campaign.gbrainVersion,
        gbrain_commit_source: report.gbrain_target.source ?? null,
        gbrain_package_sha256: report.gbrain_target.package_sha256 ?? null,
        checked_at: report.live_preflight?.checked_at ?? new Date().toISOString(),
      }, null, 2) + '\n',
    );
  }
  console.log(JSON.stringify(report, null, 2));
}

export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const outRaw = parseOutDirFlag(argv);
  const out = resolve(outRaw ?? '.');
  if (cmd === 'preflight') return cmdPreflight(argv, outRaw);
  if (cmd === 'prepare') return cmdPrepare(argv, out, parsePositiveInt(flag(argv, '--pilot-count'), 10, '--pilot-count'));
  if (cmd === 'retrieve') return cmdRetrieve(argv, out);
  if (cmd === 'answer') return cmdAnswer(argv, out);
  if (cmd === 'judge') return cmdJudge(argv, out);
  if (cmd === 'panel-export') return cmdPanelExport(argv, out);
  if (cmd === 'panel-label') return cmdPanelLabel(argv, out);
  if (cmd === 'panel-check') return cmdPanelCheck(argv, out);
  if (cmd === 'analyze') return cmdAnalyze(argv, out);
  throw new Error(`unknown command ${cmd ?? '(none)'}; expected preflight|prepare|retrieve|answer|judge|panel-export|panel-label|panel-check|analyze`);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}

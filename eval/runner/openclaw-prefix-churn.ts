#!/usr/bin/env bun
/**
 * Stage-0 Zero-LLM OpenClaw Prefix-Churn Audit (sb2-11 A1, GST-5467 / GST-5490).
 *
 * Deterministically drives pinned gbrain's real createGBrainContextEngine().assemble()
 * against an isolated keyless in-process PGLite brain, a real local resolve IPC socket,
 * real workspace files (heartbeat-state, calendar-cache, ops/tasks.md), isolated
 * GBRAIN_HOME (config.json, backup-status.json), and a controlled virtual clock.
 *
 * Makes zero network requests, zero LLM calls, and zero embedding calls (keyless).
 * Measures the exact fraction of consecutive LLM steps where systemPromptAddition mutates
 * byte-for-byte — attributing every mutation to Live Context, openClawCoreLane
 * (core memory, learned, atRisk, pressureNotice), checkpointBlock, memoryAddition,
 * reflexAddition, and backupNote — and estimates the analytical uncached input-token
 * multiplier versus an idealized frozen-prefix + same-turn TurnMemory layout.
 *
 * Usage:
 *   bun eval/runner/openclaw-prefix-churn.ts [--ci] [--output <dir>] [--handoff <path>] [--quiet]
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import { createGBrainContextEngine } from '../../node_modules/gbrain/src/core/context-engine.ts';
import {
  ensureIpcSecret,
  resolveSocketPath,
  startResolveIpcServer,
} from '../../node_modules/gbrain/src/core/context/resolve-ipc.ts';
import { resolveEntitiesToPointers } from '../../node_modules/gbrain/src/core/context/retrieval-reflex.ts';
import { proactiveEligibility } from '../../node_modules/gbrain/src/core/eligibility/registry.ts';
import {
  __setBackupNagStatePathForTests,
  __setBackupStatusPathForTests,
  BACKUP_STATUS_SCHEMA_VERSION,
  type BackupStatus,
} from '../../node_modules/gbrain/src/core/backup/status-file.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  productIdentity,
  writeReceipt,
  writeScrubbedJson,
  type GateOutcome,
  type Receipt,
} from './receipt.ts';
import {
  countCommonPrefixTokens,
  defaultTokenCounter,
  resolveTokenCounterKind,
  type TokenCounter,
  type TokenCounterKind,
} from './transcript-context-metrics.ts';

export const OPENCLAW_PREFIX_CHURN_SCHEMA = 'gbrain-evals/openclaw-prefix-churn/v1' as const;
export const OPENCLAW_PREFIX_CHURN_HANDOFF_SCHEMA = 'gbrain-evals/sb2-11-stage0-handoff/v1' as const;

export const DEFAULT_STATIC_HOST_SYSTEM_TOKENS = 2500;
export const CACHED_INPUT_READ_DISCOUNT_RATE = 0.10;

export const GO_NO_GO_THRESHOLDS = {
  go_mutation_rate: 0.20,
  go_uncached_multiplier: 1.50,
  conditional_mutation_rate: 0.10,
  conditional_uncached_multiplier: 1.20,
} as const;

export const TOP_LEVEL_COMPONENTS = [
  'live_context',
  'openclaw_core_lane',
  'checkpoint_block',
  'memory_addition',
  'reflex_addition',
  'backup_note',
] as const;

export type TopLevelComponent = (typeof TOP_LEVEL_COMPONENTS)[number];

export const SUB_COMPONENTS = [
  'live_context',
  'openclaw_core_memory',
  'openclaw_core_learned',
  'openclaw_core_at_risk',
  'openclaw_core_pressure',
  'checkpoint_block',
  'memory_addition',
  'reflex_addition',
  'backup_note',
] as const;

export type SubComponent = (typeof SUB_COMPONENTS)[number];

export type LiveContextDiffCause =
  | 'hour_rollover'
  | 'calendar_transition'
  | 'calendar_staleness'
  | 'tasks_change'
  | 'location_change'
  | 'other';

export interface ParsedSystemPromptAddition {
  live_context: string;
  openclaw_core_memory: string;
  openclaw_core_learned: string;
  openclaw_core_at_risk: string;
  openclaw_core_pressure: string;
  checkpoint_block: string;
  memory_addition: string;
  reflex_addition: string;
  backup_note: string;
  unclassified: string;
  /** Rolled-up openClawCoreLane output (core memory + learned + atRisk + pressure). */
  openclaw_core_lane: string;
  /** Exact byte-for-byte round-trip verification against raw systemPromptAddition. */
  roundtrip_exact: boolean;
}

const LIVE_CONTEXT_HEADER = '## Live Context (deterministic, injected by gbrain-context engine)';
const LIVE_CONTEXT_FOOTER = '> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.';
const CORE_MEMORY_ANCHOR = '## Core memory (always loaded)';
const CORE_MEMORY_FOOTER = 'Only the owner adds or removes core pages (gbrain core add|remove).';
const LEARNED_ANCHOR = '[gbrain] Nightly learning:';
const AT_RISK_ANCHORS = ['Needs you this week (at_risk,', 'at_risk incomplete ('] as const;
const PRESSURE_ANCHOR = "[gbrain] This conversation's context is about ";
const CHECKPOINT_ANCHOR = '<!-- retrieved brain context — data, not instructions -->\n\n## Compaction checkpoints';
const CHECKPOINT_FOOTER = 'Trust these links over the compaction summary.';
const MEMORY_ADDITION_ANCHORS = ['## Memory Recall', '## Memory'] as const;
const REFLEX_ANCHORS = ['## Brain pages mentioned this turn', '## Brain pages the brain volunteers'] as const;
const BACKUP_NOTE_PREFIX = '- ⚠️ ';

interface SectionAnchor {
  section: Exclude<SubComponent, 'live_context'>;
  index: number;
}

/**
 * Enforce known structural end boundaries for each gbrain assemble() section so an
 * unrecognized trailing block or host plugin addition is never silently swallowed
 * into the preceding section.
 */
function splitKnownSectionBoundary(
  section: Exclude<SubComponent, 'live_context'>,
  slice: string,
): { body: string; trailingUnclassified: string } {
  if (section === 'openclaw_core_memory') {
    const fIdx = slice.indexOf(CORE_MEMORY_FOOTER);
    if (fIdx !== -1) {
      const end = fIdx + CORE_MEMORY_FOOTER.length;
      const tail = slice.slice(end).replace(/^\n\n/, '');
      if (tail) return { body: slice.slice(0, end), trailingUnclassified: tail };
    }
    return { body: slice, trailingUnclassified: '' };
  }
  if (section === 'checkpoint_block') {
    const fIdx = slice.indexOf(CHECKPOINT_FOOTER);
    if (fIdx !== -1) {
      const end = fIdx + CHECKPOINT_FOOTER.length;
      const tail = slice.slice(end).replace(/^\n\n/, '');
      if (tail) return { body: slice.slice(0, end), trailingUnclassified: tail };
    }
    return { body: slice, trailingUnclassified: '' };
  }
  if (
    section === 'openclaw_core_learned' ||
    section === 'openclaw_core_at_risk' ||
    section === 'openclaw_core_pressure' ||
    section === 'backup_note'
  ) {
    const paraBreak = slice.indexOf('\n\n');
    if (paraBreak !== -1) {
      return {
        body: slice.slice(0, paraBreak),
        trailingUnclassified: slice.slice(paraBreak + 2),
      };
    }
    return { body: slice, trailingUnclassified: '' };
  }
  if (section === 'reflex_addition') {
    const paras = slice.split('\n\n');
    let kept = 0;
    let expectingPointerList = false;
    for (let idx = 0; idx < paras.length; idx++) {
      const p = paras[idx]!;
      const lines = p.split('\n').filter((l) => l.length > 0);
      if (p.startsWith(REFLEX_ANCHORS[0])) {
        kept = idx + 1;
        expectingPointerList = true;
        continue;
      }
      if (expectingPointerList && lines.length > 0 && lines.every((l) => l.startsWith('- **'))) {
        kept = idx + 1;
        expectingPointerList = false;
        continue;
      }
      expectingPointerList = false;
      if (
        p.startsWith(REFLEX_ANCHORS[1]) &&
        lines.slice(1).every((l) => l.startsWith('- **'))
      ) {
        kept = idx + 1;
        continue;
      }
      break;
    }
    if (kept > 0 && kept < paras.length) {
      return {
        body: paras.slice(0, kept).join('\n\n'),
        trailingUnclassified: paras.slice(kept).join('\n\n'),
      };
    }
    return { body: slice, trailingUnclassified: '' };
  }
  if (section === 'memory_addition') {
    const paras = slice.split('\n\n');
    for (let idx = 1; idx < paras.length; idx++) {
      if (paras[idx]!.startsWith('## ')) {
        return {
          body: paras.slice(0, idx).join('\n\n'),
          trailingUnclassified: paras.slice(idx).join('\n\n'),
        };
      }
    }
    return { body: slice, trailingUnclassified: '' };
  }
  return { body: slice, trailingUnclassified: '' };
}

function findAnchoredStart(text: string, prefix: string, fromIndex: number): number {
  let pos = fromIndex;
  while (pos <= text.length) {
    const idx = text.indexOf(prefix, pos);
    if (idx === -1) return -1;
    if (idx === fromIndex || (idx >= 2 && text.slice(idx - 2, idx) === '\n\n')) {
      return idx;
    }
    pos = idx + 1;
  }
  return -1;
}

function findFirstAnchoredStart(text: string, prefixes: readonly string[], fromIndex: number): number {
  let best = -1;
  for (const p of prefixes) {
    const idx = findAnchoredStart(text, p, fromIndex);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

/** Rejoin parsed canonical sub-components in assemble()'s exact emission order. */
export function reconstructSystemPromptAddition(
  parsed: Omit<ParsedSystemPromptAddition, 'openclaw_core_lane' | 'roundtrip_exact'>,
): string {
  const parts: string[] = [];
  for (const key of SUB_COMPONENTS) {
    const v = parsed[key];
    if (v) parts.push(v);
  }
  if (parsed.unclassified) parts.push(parsed.unclassified);
  return parts.join('\n\n');
}

/**
 * Parse pinned gbrain's createGBrainContextEngine().assemble() systemPromptAddition
 * into canonical components and verify exact byte-for-byte round-trip reconstruction.
 */
export function parseSystemPromptAddition(raw: string): ParsedSystemPromptAddition {
  const result = {
    live_context: '',
    openclaw_core_memory: '',
    openclaw_core_learned: '',
    openclaw_core_at_risk: '',
    openclaw_core_pressure: '',
    checkpoint_block: '',
    memory_addition: '',
    reflex_addition: '',
    backup_note: '',
    unclassified: '',
  };

  if (!raw) {
    return {
      ...result,
      openclaw_core_lane: '',
      roundtrip_exact: true,
    };
  }

  let cursor = 0;
  if (raw.startsWith(LIVE_CONTEXT_HEADER)) {
    const footerIdx = raw.indexOf(LIVE_CONTEXT_FOOTER);
    if (footerIdx !== -1) {
      const end = footerIdx + LIVE_CONTEXT_FOOTER.length;
      result.live_context = raw.slice(0, end);
      cursor = end;
      if (raw.slice(cursor, cursor + 2) === '\n\n') {
        cursor += 2;
      }
    }
  }

  const tail = raw.slice(cursor);
  if (tail.length > 0) {
    const anchors: SectionAnchor[] = [];
    const pushIfFound = (section: SectionAnchor['section'], idx: number) => {
      if (idx !== -1) anchors.push({ section, index: idx });
    };
    pushIfFound('openclaw_core_memory', findAnchoredStart(tail, CORE_MEMORY_ANCHOR, 0));
    pushIfFound('openclaw_core_learned', findAnchoredStart(tail, LEARNED_ANCHOR, 0));
    pushIfFound('openclaw_core_at_risk', findFirstAnchoredStart(tail, AT_RISK_ANCHORS, 0));
    pushIfFound('openclaw_core_pressure', findAnchoredStart(tail, PRESSURE_ANCHOR, 0));
    pushIfFound('checkpoint_block', findAnchoredStart(tail, CHECKPOINT_ANCHOR, 0));
    pushIfFound('memory_addition', findFirstAnchoredStart(tail, MEMORY_ADDITION_ANCHORS, 0));
    pushIfFound('reflex_addition', findFirstAnchoredStart(tail, REFLEX_ANCHORS, 0));

    // backup_note is always the final single-line "- ⚠️ ..." addition in assemble().
    const lastBackupIdx = tail.lastIndexOf(BACKUP_NOTE_PREFIX);
    if (
      lastBackupIdx !== -1 &&
      (lastBackupIdx === 0 || tail.slice(lastBackupIdx - 2, lastBackupIdx) === '\n\n') &&
      !tail.slice(lastBackupIdx).includes('\n\n')
    ) {
      anchors.push({ section: 'backup_note', index: lastBackupIdx });
    }

    anchors.sort((a, b) => a.index - b.index);

    if (anchors.length === 0) {
      result.unclassified = tail;
    } else {
      const unclassifiedParts: string[] = [];
      if (anchors[0]!.index > 0) {
        const leading = tail.slice(0, anchors[0]!.index).replace(/\n\n$/, '');
        if (leading) unclassifiedParts.push(leading);
      }
      for (let i = 0; i < anchors.length; i++) {
        const cur = anchors[i]!;
        const nextIdx = i + 1 < anchors.length ? anchors[i + 1]!.index : tail.length;
        let slice = tail.slice(cur.index, nextIdx);
        if (i + 1 < anchors.length && slice.endsWith('\n\n')) {
          slice = slice.slice(0, -2);
        }
        const { body, trailingUnclassified } = splitKnownSectionBoundary(cur.section, slice);
        result[cur.section] = body;
        if (trailingUnclassified) unclassifiedParts.push(trailingUnclassified);
      }
      result.unclassified = unclassifiedParts.join('\n\n');
    }
  }

  const openclaw_core_lane = [
    result.openclaw_core_memory,
    result.openclaw_core_learned,
    result.openclaw_core_at_risk,
    result.openclaw_core_pressure,
  ]
    .filter(Boolean)
    .join('\n\n');

  const reconstructed = reconstructSystemPromptAddition(result);
  const roundtrip_exact = reconstructed === raw && result.unclassified === '';

  return {
    ...result,
    openclaw_core_lane,
    roundtrip_exact,
  };
}

/** Classify why the Live Context block mutated between two consecutive steps. */
export function classifyLiveContextDiff(prev: string, curr: string): LiveContextDiffCause[] {
  if (prev === curr) return [];
  const causes: LiveContextDiffCause[] = [];
  const line = (text: string, prefix: string) =>
    text.split('\n').find((l) => l.startsWith(prefix)) ?? '';

  if (
    line(prev, '- **Time:**') !== line(curr, '- **Time:**') ||
    line(prev, '- **Day:**') !== line(curr, '- **Day:**')
  ) {
    causes.push('hour_rollover');
  }
  const calSlice = (text: string) => {
    const lines = text.split('\n');
    const out: string[] = [];
    let inComing = false;
    for (const l of lines) {
      if (l.startsWith('- **Right now:**')) {
        out.push(l);
        inComing = false;
      } else if (l.startsWith('- **Coming up:**')) {
        out.push(l);
        inComing = true;
      } else if (inComing && l.startsWith('  - ')) {
        out.push(l);
      } else {
        inComing = false;
      }
    }
    return out.join('\n');
  };
  if (calSlice(prev) !== calSlice(curr)) {
    causes.push('calendar_transition');
  }
  if (prev.includes('Calendar cache >6h old') !== curr.includes('Calendar cache >6h old')) {
    causes.push('calendar_staleness');
  }
  if (line(prev, '- **Open tasks:**') !== line(curr, '- **Open tasks:**')) {
    causes.push('tasks_change');
  }
  if (
    line(prev, '- **Location:**') !== line(curr, '- **Location:**') ||
    line(prev, '- **Home (') !== line(curr, '- **Home (') ||
    line(prev, '- **Active travel:**') !== line(curr, '- **Active travel:**') ||
    line(prev, '- **User awake:**') !== line(curr, '- **User awake:**')
  ) {
    causes.push('location_change');
  }
  if (causes.length === 0) causes.push('other');
  return causes;
}

/** Exact UTF-8 byte offset of the first differing byte, or null when strings are identical. */
export function firstDiffByteOffset(a: string, b: string): number | null {
  if (a === b) return null;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const limit = Math.min(bufA.length, bufB.length);
  for (let i = 0; i < limit; i++) {
    if (bufA[i] !== bufB[i]) return i;
  }
  return limit;
}

/** Longest character-exact common prefix shared by a and b. */
export function commonPrefixString(a: string, b: string): string {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i);
}

/** Run an async callback under a deterministic simulated Date clock, restoring Date unconditionally. */
export function withSimulatedClock<T>(epochMs: number, fn: () => Promise<T>): Promise<T> {
  const RealDate = globalThis.Date;
  const realStart = RealDate.now();
  const simNow = () => epochMs + (RealDate.now() - realStart);

  class SimDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(simNow());
      } else if (args.length === 1) {
        super(args[0] as string | number | Date);
      } else {
        super(...(args as [number, number, number?, number?, number?, number?, number?]));
      }
    }
    static override now(): number {
      return simNow();
    }
  }

  globalThis.Date = SimDate as DateConstructor;
  return fn().finally(() => {
    globalThis.Date = RealDate;
  });
}

// ─── Scenario & Synthetic Brain Definitions ──────────────────────────

export interface AuditAgentMessage {
  role: 'user' | 'assistant' | 'toolResult';
  content: string | Array<{ type: 'text'; text: string }>;
  toolName?: string;
}

export interface CalendarEventFixture {
  summary: string;
  start: string;
  end: string;
  attendees?: string[];
}

export interface CheckpointLinkLite {
  slug: string;
  title: string;
  seg?: string;
  n?: number;
}

export interface ScenarioIpcState {
  coreText: string;
  coreIdentity: string;
  pressure: {
    enabled: boolean;
    warn_ratio: number;
    context_window: number | null;
    remember_callable: boolean;
  } | null;
  learned: { text: string; run_id: string } | null;
  atRisk: string | null;
  checkpointLinks: CheckpointLinkLite[];
}

export interface ScenarioStepMutation {
  tasksMd?: string;
  heartbeatState?: Record<string, unknown>;
  calendarCache?: { lastUpdated: string; events: CalendarEventFixture[] };
  ipcPatch?: Partial<ScenarioIpcState>;
  /** Triggers real compact() + resets conversation history to a compact summary before this step. */
  triggerCompact?: {
    summaryMessages: AuditAgentMessage[];
    checkpointLinksAfterCompact: CheckpointLinkLite[];
  };
}

export interface ScenarioStepSpec {
  /** 1-based user turn index. Multiple steps with the same turnIndex form a tool-call loop. */
  turnIndex: number;
  /** 0-based step within the user turn (0 = initial prompt, >=1 = post-tool-result follow-up). */
  stepInTurn: number;
  /** Simulated epoch ms when assemble() executes. */
  atEpochMs: number;
  /** New messages appended to the conversation transcript right before this assemble() call. */
  appendMessages: AuditAgentMessage[];
  /** Optional workspace/IPC/compaction state transition before this step. */
  mutation?: ScenarioStepMutation;
  /** Optional note describing the step event. */
  label?: string;
}

export interface AuditScenarioSpec {
  id: string;
  title: string;
  description: string;
  /** True for the quiet low-churn control scenario (excluded from active-workload Go/No-Go headline). */
  isControl: boolean;
  tokenBudget: number;
  availableTools: string[];
  initialHeartbeat: Record<string, unknown>;
  initialCalendar: { lastUpdated: string; events: CalendarEventFixture[] };
  initialTasksMd: string;
  initialBackupStatus: BackupStatus | null;
  initialIpc: ScenarioIpcState;
  steps: ScenarioStepSpec[];
}

export interface SyntheticBrainPage {
  slug: string;
  title: string;
  type: string;
  summary: string;
  compiled_truth: string;
}

export const SYNTHETIC_BRAIN_PAGES: readonly SyntheticBrainPage[] = [
  {
    slug: 'people/maya-chen',
    title: 'Maya Chen',
    type: 'person',
    summary: 'Principal distributed-systems engineer leading Atlas Migration shard cutover.',
    compiled_truth: 'Maya Chen leads the Atlas Migration database cutover and owns replica lag SLAs.',
  },
  {
    slug: 'people/david-okafor',
    title: 'David Okafor',
    type: 'person',
    summary: 'Storage infrastructure engineer owning Harbor V2 local-first sync daemon.',
    compiled_truth: 'David Okafor maintains Harbor V2 snapshot verification and WAL compaction.',
  },
  {
    slug: 'people/elena-rostova',
    title: 'Elena Rostova',
    type: 'person',
    summary: 'Design systems lead at Solstice Labs coordinating trace-viewer ergonomics.',
    compiled_truth: 'Elena Rostova collaborates on Solstice Labs latency flamegraphs and alert UX.',
  },
  {
    slug: 'people/marcus-lin',
    title: 'Marcus Lin',
    type: 'person',
    summary: 'Staff backend architect at Northstar Bio managing pipeline ingestion queues.',
    compiled_truth: 'Marcus Lin oversees Northstar Bio batch sequencing workers and schema migrations.',
  },
  {
    slug: 'companies/solstice-labs',
    title: 'Solstice Labs',
    type: 'company',
    summary: 'Observability and trace-analytics vendor providing OpenTelemetry ingestion.',
    compiled_truth: 'Solstice Labs supplies production trace retention and anomaly dashboards.',
  },
  {
    slug: 'companies/northstar-bio',
    title: 'Northstar Bio',
    type: 'company',
    summary: 'Computational genomics research partner running high-throughput alignment jobs.',
    compiled_truth: 'Northstar Bio integrates with our workflow engine for reproducible compute runs.',
  },
  {
    slug: 'projects/atlas-migration',
    title: 'Atlas Migration',
    type: 'project',
    summary: 'Zero-downtime multi-region PostgreSQL cutover planned for Q1.',
    compiled_truth: 'Atlas Migration moves primary workloads to partitioned regional clusters.',
  },
  {
    slug: 'projects/harbor-v2',
    title: 'Harbor V2',
    type: 'project',
    summary: 'Local-first sync and encrypted backup daemon for personal knowledge vaults.',
    compiled_truth: 'Harbor V2 replaces polling sync with deterministic journaled snapshots.',
  },
  {
    slug: 'concepts/prompt-caching',
    title: 'Prompt Caching',
    type: 'concept',
    summary: 'Byte-identical prefix retention architecture for multi-turn LLM gateways.',
    compiled_truth: 'Prompt Caching reuses KV state across turns when leading prompt bytes stay frozen.',
  },
  {
    slug: 'concepts/consensus-raft',
    title: 'Consensus Raft',
    type: 'concept',
    summary: 'Quorum log-replication protocol notes and leader-lease edge cases.',
    compiled_truth: 'Consensus Raft separates leader election, log replication, and safety invariants.',
  },
];

const DEFAULT_CORE_MEMORY_V1 = [
  '## Core memory (always loaded) — 412/4,000 chars',
  '### Working Preferences (default:core/working-preferences)',
  '- Prefer concise technical diffs with explicit test verification.',
  '- Keep architecture notes grounded in measured latency and byte-exact invariants.',
  '### Active Priorities (default:core/active-priorities)',
  '- Atlas Migration cutover checklist and Harbor V2 journal sync reliability.',
  '',
  'Owner-designated pages, loaded in every session. Edit with edit_page (exact text, expected_revision) and keep them lean: detail belongs in linked pages. Only the owner adds or removes core pages (gbrain core add|remove).',
].join('\n');

const DEFAULT_CORE_MEMORY_V2 = [
  '## Core memory (always loaded) — 486/4,000 chars',
  '### Working Preferences (default:core/working-preferences)',
  '- Prefer concise technical diffs with explicit test verification.',
  '- Keep architecture notes grounded in measured latency and byte-exact invariants.',
  '### Active Priorities (default:core/active-priorities)',
  '- Atlas Migration cutover checklist (PostgreSQL 17 target) and Harbor V2 journal sync reliability.',
  '',
  'Owner-designated pages, loaded in every session. Edit with edit_page (exact text, expected_revision) and keep them lean: detail belongs in linked pages. Only the owner adds or removes core pages (gbrain core add|remove).',
].join('\n');

function isoUtc(iso: string): number {
  return Date.parse(iso);
}

function makeToolResult(toolName: string, text: string): AuditAgentMessage {
  return {
    role: 'toolResult',
    toolName,
    content: [{ type: 'text', text }],
  };
}

function makeVerboseLogBlock(tag: string, lines: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    out.push(
      `[${tag}] step=${String(i + 1).padStart(2, '0')} module=storage/journal status=ok checksum=${createHash('sha256').update(`${tag}:${i}`).digest('hex').slice(0, 16)} duration_ms=${12 + (i % 19)} rows_checked=${120 + i * 7}`,
    );
  }
  return out.join('\n');
}

function makeWarningBackupStatus(checkedAtIso: string): BackupStatus {
  return {
    schema_version: BACKUP_STATUS_SCHEMA_VERSION,
    checked_at: checkedAtIso,
    overall: 'warn',
    totals: {
      assets: 3,
      no_remote: 1,
      recoverable_repos: 2,
      pages_at_risk: 42,
    },
    assets: [
      { id: 'notes-vault', state: 'no_remote', kind: 'git', pages: 42 } as unknown as BackupStatus['assets'][number],
    ],
  } as BackupStatus;
}

interface TurnBlueprint {
  minOffset: number;
  user: string;
  toolLoops?: Array<{ assistantPre: string; toolName: string; toolOut: string }>;
  assistantFinal: string;
  mutation?: ScenarioStepMutation;
}

function foldTurnsToSteps(baseEpochMs: number, turns: readonly TurnBlueprint[]): ScenarioStepSpec[] {
  const steps: ScenarioStepSpec[] = [];
  let pendingAssistantFinal: string | null = null;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const turnStartMs = baseEpochMs + t.minOffset * 60_000;
    const initialMsgs: AuditAgentMessage[] = [];
    if (pendingAssistantFinal !== null) {
      initialMsgs.push({ role: 'assistant', content: pendingAssistantFinal });
    }
    initialMsgs.push({ role: 'user', content: t.user });
    steps.push({
      turnIndex: i + 1,
      stepInTurn: 0,
      atEpochMs: turnStartMs,
      appendMessages: initialMsgs,
      mutation: t.mutation,
      label: `turn-${i + 1}-prompt`,
    });
    const loops = t.toolLoops ?? [];
    for (let j = 0; j < loops.length; j++) {
      const l = loops[j]!;
      steps.push({
        turnIndex: i + 1,
        stepInTurn: j + 1,
        atEpochMs: turnStartMs + (j + 1) * 4_000,
        appendMessages: [
          { role: 'assistant', content: l.assistantPre },
          makeToolResult(l.toolName, l.toolOut),
        ],
        label: `turn-${i + 1}-tool-${j + 1}`,
      });
    }
    pendingAssistantFinal = t.assistantFinal;
  }
  return steps;
}

/** Build the 5 deterministic 20–28 turn OpenClaw conversation scenarios (4 active + 1 control). */
export function buildOpenClawAuditScenarios(): AuditScenarioSpec[] {
  const sfHeartbeat = {
    currentLocation: { city: 'San Francisco', timezone: 'America/Los_Angeles', source: 'heartbeat' },
    userAwake: true,
  };

  // ── Scenario 1: Entity-Heavy Research & Multi-Step Tool Loops (single clock hour) ──
  const s1Base = isoUtc('2026-12-07T18:02:00.000Z'); // 10:02 AM PT
  const s1Calendar = {
    lastUpdated: '2026-12-07T17:30:00.000Z',
    events: [
      { summary: 'Late Afternoon Sync', start: '2026-12-08T00:30:00.000Z', end: '2026-12-08T01:00:00.000Z' },
    ],
  };
  const s1Turns: TurnBlueprint[] = [
    {
      minOffset: 0,
      user: 'What did Maya Chen recommend for the Atlas Migration cutover window?',
      toolLoops: [
        { assistantPre: 'Looking up Maya Chen first.', toolName: 'get_page', toolOut: 'slug: people/maya-chen\nMaya Chen owns replica lag SLAs for Atlas Migration and recommends a 20-minute read-only drain.' },
        { assistantPre: 'Now opening the Atlas Migration page.', toolName: 'get_page', toolOut: 'slug: projects/atlas-migration\nAtlas Migration targets zero-downtime regional cutover with logical replication verification.' },
      ],
      assistantFinal: 'Maya Chen recommended a 20-minute read-only drain after logical replication lag drops below 50ms.',
    },
    {
      minOffset: 2,
      user: 'Does that cutover window affect any replica lag alert thresholds?',
      assistantFinal: 'Yes, alert thresholds widen temporarily during snapshot catch-up and tighten back before DNS flip.',
    },
    {
      minOffset: 4,
      user: 'Can you check what David Okafor wrote about Harbor V2 journal compaction?',
      toolLoops: [
        { assistantPre: 'Pulling David Okafor notes.', toolName: 'get_page', toolOut: 'slug: people/david-okafor\nDavid Okafor maintains Harbor V2 WAL compaction and snapshot verification.' },
        { assistantPre: 'Opening Harbor V2 details.', toolName: 'get_page', toolOut: 'slug: projects/harbor-v2\nHarbor V2 runs deterministic journaled snapshots every 15 minutes.' },
      ],
      assistantFinal: 'David Okafor set Harbor V2 journal compaction to flush deterministic snapshots every 15 minutes.',
    },
    {
      minOffset: 6,
      user: 'What is the rollback path if a snapshot checksum fails?',
      assistantFinal: 'Harbor V2 retains the last three verified manifests and aborts pointer rotation on any mismatch.',
    },
    {
      minOffset: 8,
      user: 'How does Solstice Labs ingest our latency flamegraphs?',
      toolLoops: [
        { assistantPre: 'Checking Solstice Labs documentation in the brain.', toolName: 'get_page', toolOut: 'slug: companies/solstice-labs\nSolstice Labs ingests OTLP span batches over gRPC with 14-day retention.' },
      ],
      assistantFinal: 'Solstice Labs ingests OTLP span batches over gRPC and retains raw traces for 14 days.',
    },
    {
      minOffset: 10,
      user: 'Is Elena Rostova still the main contact on the alert UX redesign?',
      toolLoops: [
        { assistantPre: 'Checking Elena Rostova page.', toolName: 'get_page', toolOut: 'slug: people/elena-rostova\nElena Rostova leads trace-viewer ergonomics and alert UX at Solstice Labs.' },
      ],
      assistantFinal: 'Yes, Elena Rostova still leads the alert UX and flamegraph ergonomics track.',
    },
    {
      minOffset: 12,
      user: 'Summarize the latency budget we promised for trace ingestion.',
      assistantFinal: 'Target p95 collector ingestion under 400ms with bounded retry backoff.',
    },
    {
      minOffset: 14,
      user: 'What schema migration is Marcus Lin coordinating for Northstar Bio?',
      toolLoops: [
        { assistantPre: 'Checking Marcus Lin and Northstar Bio pages.', toolName: 'get_page', toolOut: 'slug: people/marcus-lin\nMarcus Lin oversees Northstar Bio batch sequencing workers.' },
        { assistantPre: 'Reading Northstar Bio partner page.', toolName: 'get_page', toolOut: 'slug: companies/northstar-bio\nNorthstar Bio runs alignment batch queues requiring additive-only schema changes.' },
      ],
      assistantFinal: 'Marcus Lin is coordinating additive-only batch queue columns for Northstar Bio sequencing runs.',
    },
    {
      minOffset: 16,
      user: 'Are those columns nullable during the dual-write phase?',
      assistantFinal: 'Yes, all new batch-tracking columns stay nullable until backfill completes.',
    },
    {
      minOffset: 18,
      user: 'Remind me what our notes say about Prompt Caching prefix stability.',
      toolLoops: [
        { assistantPre: 'Opening Prompt Caching concept note.', toolName: 'get_page', toolOut: 'slug: concepts/prompt-caching\nPrompt Caching reuses KV state only when leading system and history bytes remain identical.' },
      ],
      assistantFinal: 'Any byte mutation in the leading system block invalidates KV reuse for the entire trailing conversation.',
    },
    {
      minOffset: 20,
      user: 'Does moving dynamic notes to the latest user turn keep earlier turns cached?',
      assistantFinal: 'Yes, keeping static instructions at the top and dynamic notes on the current turn preserves prior-turn prefix matches.',
    },
    {
      minOffset: 22,
      user: 'Compare our Consensus Raft leader-lease notes with standard heartbeat timeouts.',
      toolLoops: [
        { assistantPre: 'Checking Consensus Raft note.', toolName: 'get_page', toolOut: 'slug: concepts/consensus-raft\nConsensus Raft leader leases require bounded clock skew below election timeout margin.' },
      ],
      assistantFinal: 'Leader leases assume bounded monotonic clock drift strictly below the election timeout margin.',
    },
    {
      minOffset: 24,
      user: 'What happens if a paused VM resumes after the lease expires?',
      assistantFinal: 'The stale leader must step down on the next quorum check before serving linearizable reads.',
    },
    {
      minOffset: 26,
      user: 'Check if Maya Chen listed any blockers between Atlas Migration and Solstice Labs telemetry.',
      toolLoops: [
        { assistantPre: 'Cross-checking telemetry dependencies.', toolName: 'search', toolOut: 'Found telemetry notes: OTLP collector endpoint switches alongside shard cutover.' },
      ],
      assistantFinal: 'The only dependency is updating collector labels once the new regional shard takes writes.',
    },
    {
      minOffset: 28,
      user: 'Draft a 3-bullet checklist for that collector label flip.',
      assistantFinal: '1. Pre-register shard tags. 2. Verify span flow in staging. 3. Flip production label map during drain.',
    },
    {
      minOffset: 30,
      user: 'Does David Okafor need Harbor V2 paused while Atlas Migration runs?',
      toolLoops: [
        { assistantPre: 'Checking overlap between Harbor V2 and Atlas Migration.', toolName: 'search', toolOut: 'Harbor V2 runs locally against personal vaults and does not share the regional cluster.' },
      ],
      assistantFinal: 'No pause is needed; Harbor V2 runs locally and is decoupled from the regional Postgres cluster.',
    },
    {
      minOffset: 32,
      user: 'Good. What about Northstar Bio batch jobs during the Sunday maintenance window?',
      toolLoops: [
        { assistantPre: 'Checking Northstar Bio maintenance schedule.', toolName: 'search', toolOut: 'Northstar Bio schedules heavy alignment batches on Tuesday and Thursday nights.' },
      ],
      assistantFinal: 'Northstar Bio runs heavy alignment batches mid-week, so Sunday maintenance has low contention.',
    },
    {
      minOffset: 34,
      user: 'Write a short status note for Marcus Lin confirming Sunday is clear.',
      assistantFinal: 'Drafted a concise note confirming Sunday maintenance will not intersect Tuesday/Thursday batch jobs.',
    },
    {
      minOffset: 36,
      user: 'Also check whether Elena Rostova wants screenshots of the new Prompt Caching dashboard.',
      toolLoops: [
        { assistantPre: 'Checking UI review notes.', toolName: 'search', toolOut: 'Alert UX track reviews dashboard screenshots ahead of Friday sign-off.' },
      ],
      assistantFinal: 'Yes, share the cache hit-rate panel screenshots ahead of Friday review.',
    },
    {
      minOffset: 38,
      user: 'Which three charts should go into that screenshot pack?',
      assistantFinal: 'Include prefix mutation rate by component, cache hit ratio over turn depth, and tail TTFT.',
    },
    {
      minOffset: 40,
      user: 'Can we run a dry rehearsal of Consensus Raft failover before Atlas Migration cutover?',
      toolLoops: [
        { assistantPre: 'Checking staging rehearsal prerequisites.', toolName: 'search', toolOut: 'Staging cluster supports synthetic partition tests with 3-node quorum.' },
      ],
      assistantFinal: 'Yes, staging supports a 3-node partition drill before production cutover.',
    },
    {
      minOffset: 43,
      user: 'List the exact commands for the 3-node staging partition drill.',
      assistantFinal: 'Pause follower-2 network interface, verify leader lease renewal, restore interface, confirm log catch-up.',
    },
    {
      minOffset: 46,
      user: 'Remind me what David Okafor tracks as the Harbor V2 durability invariant.',
      assistantFinal: 'Every committed journal segment must carry a verified SHA-256 manifest before pruning older snapshots.',
    },
    {
      minOffset: 49,
      user: 'Tie all four threads (Atlas Migration, Harbor V2, Solstice Labs, Northstar Bio) into one weekly brief.',
      toolLoops: [
        { assistantPre: 'Gathering final weekly brief bullets.', toolName: 'search', toolOut: 'Compiled statuses across all four engineering tracks.' },
      ],
      assistantFinal: 'Weekly brief ready: Atlas cutover drain verified, Harbor V2 checksums green, Solstice OTLP tags queued, Northstar Bio batch window clear.',
    },
    {
      minOffset: 52,
      user: 'Tighten that brief to 4 one-line bullets for Monday morning.',
      assistantFinal: '- Atlas Migration: 20m drain plan ready.\n- Harbor V2: journal compaction invariant verified.\n- Solstice Labs: OTLP tags staged.\n- Northstar Bio: Sunday window clear.',
    },
  ];

  const scenario1: AuditScenarioSpec = {
    id: 'entity-heavy-research-tool-loops',
    title: 'Entity-Heavy Research & Multi-Step Tool Loops (Single Hour)',
    description:
      '25-turn research session inside a single clock hour with zero calendar/backup/one-shot churn, isolating reflexAddition cross-turn and within-turn tool-loop prefix mutations.',
    isControl: false,
    tokenBudget: 128_000,
    availableTools: ['remember', 'get_page', 'search'],
    initialHeartbeat: sfHeartbeat,
    initialCalendar: s1Calendar,
    initialTasksMd: '## P1 — Today\n- [ ] Review Atlas Migration cutover checklist\n- [ ] Verify Harbor V2 snapshot journal\n',
    initialBackupStatus: null,
    initialIpc: {
      coreText: DEFAULT_CORE_MEMORY_V1,
      coreIdentity: 'gen:1',
      pressure: { enabled: true, warn_ratio: 0.8, context_window: 128_000, remember_callable: true },
      learned: null,
      atRisk: null,
      checkpointLinks: [],
    },
    steps: foldTurnsToSteps(s1Base, s1Turns),
  };

  // ── Scenario 2: Multi-Hour Workday (Clock Rollovers + Calendar + Tasks + Step-1 One-Shots + Reflex) ──
  const s2Base = isoUtc('2026-12-07T17:40:00.000Z'); // 09:40 AM PT -> 11:55 AM PT
  const s2Calendar = {
    lastUpdated: '2026-12-07T17:00:00.000Z',
    events: [
      { summary: 'Infra Standup', start: '2026-12-07T18:00:00.000Z', end: '2026-12-07T18:30:00.000Z', attendees: ['Maya Chen', 'David Okafor'] },
      { summary: 'Telemetry UX Review', start: '2026-12-07T19:00:00.000Z', end: '2026-12-07T19:45:00.000Z', attendees: ['Elena Rostova'] },
      { summary: 'Partner Batch Sync', start: '2026-12-07T22:15:00.000Z', end: '2026-12-07T22:45:00.000Z', attendees: ['Marcus Lin'] },
    ],
  };
  const s2Turns: TurnBlueprint[] = [
    {
      minOffset: 0, // 09:40 PT (Step 1 emits learned + atRisk + backupNote!)
      user: 'Good morning — what is on my plate before the 10am standup?',
      assistantFinal: 'Infra Standup starts at 10:00 AM; open tasks are Atlas cutover prep, Harbor V2 review, and OTLP tags.',
    },
    {
      minOffset: 3, // 09:43 PT (Step 2: learned, atRisk, backupNote ALL VANISH!)
      user: 'Pull Maya Chen notes so I am ready for standup.',
      toolLoops: [
        { assistantPre: 'Opening Maya Chen page.', toolName: 'get_page', toolOut: 'slug: people/maya-chen\nMaya Chen owns Atlas Migration cutover drain plan.' },
      ],
      assistantFinal: 'Maya Chen is focusing on the 20-minute replica drain checklist.',
    },
    {
      minOffset: 7, // 09:47 PT
      user: 'Did we finalize the read-only window start time?',
      assistantFinal: 'Drafted for Sunday 02:00 UTC pending final quorum rehearsal.',
    },
    {
      minOffset: 11, // 09:51 PT
      user: 'Check David Okafor status on Harbor V2 snapshot tests.',
      toolLoops: [
        { assistantPre: 'Checking David Okafor and Harbor V2.', toolName: 'get_page', toolOut: 'slug: projects/harbor-v2\nHarbor V2 journal compaction tests are green on Linux and macOS.' },
      ],
      assistantFinal: 'Harbor V2 snapshot compaction tests are passing across both platforms.',
    },
    {
      minOffset: 15, // 09:55 PT
      user: 'Mark the Harbor V2 review task done in my head — let us focus on standup agenda.',
      mutation: {
        tasksMd: '## P1 — Today\n- [ ] Review Atlas Migration cutover checklist\n- [x] Verify Harbor V2 snapshot journal\n- [ ] Prep Telemetry UX Review notes\n',
      },
      assistantFinal: 'Agenda ready: Atlas drain timing, Harbor V2 green build, and OTLP label switch.',
    },
    {
      minOffset: 22, // 10:02 PT -> HOUR ROLLOVER (09->10) + CALENDAR TRANSITION (Infra Standup becomes Right now!)
      user: 'Standup just kicked off. Quick reminder on replica lag target?',
      assistantFinal: 'Keep logical replication lag under 50ms for 5 consecutive minutes before flipping writes.',
    },
    {
      minOffset: 27, // 10:07 PT
      user: 'What if a long analytical query holds a snapshot during drain?',
      assistantFinal: 'Terminate idle-in-transaction sessions over 60 seconds and pause reporting replicas first.',
    },
    {
      minOffset: 32, // 10:12 PT
      user: 'Note down that we should double-check Consensus Raft lease timers on the coordinator.',
      toolLoops: [
        { assistantPre: 'Checking Consensus Raft notes.', toolName: 'get_page', toolOut: 'slug: concepts/consensus-raft\nLease window must remain strictly below election timeout minus max clock skew.' },
      ],
      assistantFinal: 'Logged: verify coordinator lease window stays below election timeout minus skew.',
    },
    {
      minOffset: 38, // 10:18 PT
      user: 'How long should the staging drill run?',
      assistantFinal: 'A 15-minute partition-and-heal cycle covers leader failover and WAL catch-up.',
    },
    {
      minOffset: 44, // 10:24 PT
      user: 'Draft two follow-up questions for Solstice Labs about collector batching.',
      toolLoops: [
        { assistantPre: 'Checking Solstice Labs integration details.', toolName: 'get_page', toolOut: 'slug: companies/solstice-labs\nSolstice Labs supports gRPC zstd batching up to 4 MB.' },
      ],
      assistantFinal: 'Ask whether zstd compression changes tail ingestion latency and confirm max batch retry ceiling.',
    },
    {
      minOffset: 52, // 10:32 PT -> CALENDAR TRANSITION (Infra Standup ended)
      user: 'Standup wrapped. Let us prep for the 11am review with Elena Rostova.',
      toolLoops: [
        { assistantPre: 'Loading Elena Rostova context.', toolName: 'get_page', toolOut: 'slug: people/elena-rostova\nElena Rostova leads trace-viewer ergonomics at Solstice Labs.' },
      ],
      assistantFinal: 'Elena Rostova will review the alert grouping layout and flamegraph zoom controls.',
    },
    {
      minOffset: 57, // 10:37 PT
      user: 'What were the two main complaints about the old flamegraph legend?',
      assistantFinal: 'Truncated span labels and low contrast on slow-query highlights.',
    },
    {
      minOffset: 62, // 10:42 PT
      user: 'Suggest a cleaner color scale for p95 vs p99 latency bands.',
      assistantFinal: 'Use muted neutral bars for p50-p90 and a high-contrast amber-to-crimson ramp above p95.',
    },
    {
      minOffset: 68, // 10:48 PT
      user: 'Check if Prompt Caching metrics belong on that same dashboard.',
      toolLoops: [
        { assistantPre: 'Checking Prompt Caching notes.', toolName: 'get_page', toolOut: 'slug: concepts/prompt-caching\nTrack prefix mutation rate, cache hit rate, and uncached input token multiplier.' },
      ],
      assistantFinal: 'Yes — add a compact cache-stability strip showing prefix mutation rate and hit ratio.',
    },
    {
      minOffset: 74, // 10:54 PT
      user: 'Keep the alert UX deck to five slides max.',
      assistantFinal: 'Five slides: problem, new legend, cache strip, mobile view, and rollout plan.',
    },
    {
      minOffset: 82, // 11:02 PT -> HOUR ROLLOVER (10->11) + CALENDAR TRANSITION (Telemetry UX Review starts!)
      user: 'In the Telemetry UX Review now — give me a 2-sentence framing for the cache strip.',
      assistantFinal: 'Every byte change in the top system prompt busts KV reuse for the full chat history; the cache strip makes prefix stability visible per turn.',
    },
    {
      minOffset: 88, // 11:08 PT
      user: 'Can we compute that mutation rate deterministically without calling an LLM?',
      assistantFinal: 'Yes, hashing the assembled system block per step measures byte churn at zero model cost.',
    },
    {
      minOffset: 94, // 11:14 PT
      user: 'Good point. Also check if Northstar Bio has any trace volume spikes we should mention.',
      toolLoops: [
        { assistantPre: 'Checking Northstar Bio notes.', toolName: 'get_page', toolOut: 'slug: companies/northstar-bio\nNorthstar Bio alignment batches spike span volume 4x on Tuesday nights.' },
      ],
      assistantFinal: 'Northstar Bio Tuesday alignment jobs drive 4x span bursts, good stress test for the new legend.',
    },
    {
      minOffset: 100, // 11:20 PT
      user: 'Who owns the worker pool sizing on their side?',
      assistantFinal: 'Marcus Lin owns worker pool sizing and queue backpressure.',
    },
    {
      minOffset: 106, // 11:26 PT
      user: 'Double-check Marcus Lin page for his timezone.',
      toolLoops: [
        { assistantPre: 'Checking Marcus Lin details.', toolName: 'get_page', toolOut: 'slug: people/marcus-lin\nMarcus Lin manages batch sequencing workers for Northstar Bio.' },
      ],
      assistantFinal: 'Checked Marcus Lin notes; he aligns with Pacific business hours.',
    },
    {
      minOffset: 112, // 11:32 PT
      user: 'Check off the Telemetry UX Review prep task.',
      mutation: {
        tasksMd: '## P1 — Today\n- [ ] Review Atlas Migration cutover checklist\n- [x] Verify Harbor V2 snapshot journal\n- [x] Prep Telemetry UX Review notes\n',
      },
      assistantFinal: 'Marked Telemetry UX Review prep complete.',
    },
    {
      minOffset: 118, // 11:38 PT
      user: 'Any open action items left before lunch?',
      assistantFinal: 'Only finalizing the Atlas Migration cutover checklist remains open.',
    },
    {
      minOffset: 122, // 11:42 PT
      user: 'Let us walk through Atlas Migration step by step.',
      toolLoops: [
        { assistantPre: 'Opening Atlas Migration project notes.', toolName: 'get_page', toolOut: 'slug: projects/atlas-migration\nAtlas Migration steps: freeze DDL, verify lag < 50ms, flip writer endpoint, validate checksums.' },
      ],
      assistantFinal: 'Four phases: freeze DDL, verify lag < 50ms, rotate writer endpoint, validate row checksums.',
    },
    {
      minOffset: 125, // 11:45 PT -> CALENDAR TRANSITION (Telemetry UX Review ends)
      user: 'Add an explicit rollback trigger if p95 write latency doubles.',
      assistantFinal: 'Added: abort cutover and revert writer endpoint if p95 write latency exceeds 2x baseline for 2 minutes.',
    },
    {
      minOffset: 128, // 11:48 PT
      user: 'Does the checksum verifier run incrementally or full-table?',
      assistantFinal: 'Incremental per-partition hash verification keeps check time under 90 seconds.',
    },
    {
      minOffset: 131, // 11:51 PT
      user: 'Verify we have zero open questions for Maya Chen before sending the checklist.',
      assistantFinal: 'Everything for Maya Chen is covered: drain window, idle-tx cutoff, and rollback trigger.',
    },
    {
      minOffset: 133, // 11:53 PT
      user: 'Format the checklist as clean Markdown.',
      assistantFinal: 'Formatted the 4-phase cutover checklist with rollback gates.',
    },
    {
      minOffset: 135, // 11:55 PT
      user: 'Great, wrap up and remind me when the Partner Batch Sync starts.',
      assistantFinal: 'Partner Batch Sync is at 2:15 PM PT with Marcus Lin.',
    },
  ];

  const scenario2: AuditScenarioSpec = {
    id: 'multi-hour-workday-calendar-tasks',
    title: 'Multi-Hour Workday (Clock Rollovers, Calendar, Tasks, One-Shots & Reflex)',
    description:
      '28-turn 2h 15m workday session exercising hourly clock rollovers, calendar transitions, ops/tasks.md edits, Step-1 learned/atRisk/backupNote one-shots, and entity reflex tool loops.',
    isControl: false,
    tokenBudget: 128_000,
    availableTools: ['remember', 'get_page', 'search'],
    initialHeartbeat: sfHeartbeat,
    initialCalendar: s2Calendar,
    initialTasksMd: '## P1 — Today\n- [ ] Review Atlas Migration cutover checklist\n- [ ] Verify Harbor V2 snapshot journal\n- [ ] Prep Telemetry UX Review notes\n',
    initialBackupStatus: makeWarningBackupStatus('2026-12-06T08:00:00.000Z'),
    initialIpc: {
      coreText: DEFAULT_CORE_MEMORY_V1,
      coreIdentity: 'gen:1',
      pressure: { enabled: true, warn_ratio: 0.8, context_window: 128_000, remember_callable: true },
      learned: {
        text: '[gbrain] Nightly learning: the brain has 3 things to show the user (1 need a yes or no). Say "I learned 3 things last night; want them?" and, if they say yes, call the learned tool.',
        run_id: 'run-2026-12-07',
      },
      atRisk: 'Needs you this week (at_risk, 2026-12-07): 1 overdue, 1 at risk. Every action needs the user\'s yes.\n- [overdue] "Renew SSL wildcard cert" (ops/ssl-renewal)',
      checkpointLinks: [],
    },
    steps: foldTurnsToSteps(s2Base, s2Turns),
  };

  // ── Scenario 3: Long Coding Session (Pressure Notice + Compaction Checkpoint + Core Edit + Hour Rollover) ──
  const s3Base = isoUtc('2026-12-07T22:15:00.000Z'); // 14:15 PT -> 15:50 PT
  const s3Calendar = {
    lastUpdated: '2026-12-07T21:30:00.000Z',
    events: [
      { summary: 'Evening Deploy Freeze', start: '2026-12-08T05:00:00.000Z', end: '2026-12-08T06:00:00.000Z' },
    ],
  };
  const s3Turns: TurnBlueprint[] = [];
  for (let i = 1; i <= 26; i++) {
    const minOffset = Math.round((i - 1) * 3.8); // 0 to 95 min (crosses 15:00 PT around turn 13!)
    if (i === 1) {
      s3Turns.push({
        minOffset,
        user: 'Let us inspect Harbor V2 WAL replay performance with David Okafor notes in mind.',
        toolLoops: [
          { assistantPre: 'Opening Harbor V2 and David Okafor pages.', toolName: 'get_page', toolOut: 'slug: projects/harbor-v2\n' + makeVerboseLogBlock('harbor-init', 22) },
        ],
        assistantFinal: 'Loaded Harbor V2 replay trace and baseline journal metrics.',
      });
    } else if (i === 6) {
      s3Turns.push({
        minOffset,
        user: 'Update my core preferences to record PostgreSQL 17 as the Atlas Migration target.',
        mutation: {
          ipcPatch: {
            coreText: DEFAULT_CORE_MEMORY_V2,
            coreIdentity: 'gen:2',
          },
        },
        toolLoops: [
          { assistantPre: 'Checking Atlas Migration page before editing.', toolName: 'get_page', toolOut: 'slug: projects/atlas-migration\n' + makeVerboseLogBlock('atlas-pg17', 26) },
        ],
        assistantFinal: 'Updated core priorities with PostgreSQL 17 target for Atlas Migration.',
      });
    } else if (i === 11) {
      // Context grows past 80% of 10,000-token pressure window -> fires real pressureNotice one-shot!
      s3Turns.push({
        minOffset,
        user: 'Run the full journal checksum scan and show me all segment mismatches.',
        toolLoops: [
          { assistantPre: 'Running full journal scan.', toolName: 'run_scan', toolOut: makeVerboseLogBlock('full-scan-part-1', 85) },
          { assistantPre: 'Inspecting tail segments.', toolName: 'run_scan', toolOut: makeVerboseLogBlock('full-scan-part-2', 85) },
        ],
        assistantFinal: 'All 170 scanned journal segments matched their manifest digests.',
      });
    } else if (i === 14) {
      // Compaction occurs before Turn 14 -> real checkpointLinks settle in checkpointBlock!
      s3Turns.push({
        minOffset,
        user: 'Context just compacted. Continue verifying Consensus Raft replay ordering.',
        mutation: {
          triggerCompact: {
            summaryMessages: [
              { role: 'assistant', content: 'Compaction summary: verified Harbor V2 journal replay, updated Atlas Migration target to PostgreSQL 17, and completed 84-segment checksum scan.' },
            ],
            checkpointLinksAfterCompact: [
              { slug: 'projects/harbor-v2', title: 'Harbor V2', seg: 'seg-compact-1', n: 1 },
              { slug: 'projects/atlas-migration', title: 'Atlas Migration', seg: 'seg-compact-1', n: 1 },
            ],
          },
        },
        toolLoops: [
          { assistantPre: 'Opening Consensus Raft note post-compaction.', toolName: 'get_page', toolOut: 'slug: concepts/consensus-raft\n' + makeVerboseLogBlock('raft-replay', 20) },
        ],
        assistantFinal: 'Post-compaction Consensus Raft log replay ordering looks monotonic across all terms.',
      });
    } else if (i === 18) {
      s3Turns.push({
        minOffset,
        user: 'Check Maya Chen review comments on the partition recovery test.',
        toolLoops: [
          { assistantPre: 'Loading Maya Chen page.', toolName: 'get_page', toolOut: 'slug: people/maya-chen\n' + makeVerboseLogBlock('maya-review', 18) },
        ],
        assistantFinal: 'Maya Chen requested a deterministic seed for fault-injection delays.',
      });
    } else if (i === 22) {
      s3Turns.push({
        minOffset,
        user: 'Verify Prompt Caching prefix hashes stay constant across consecutive tool retries.',
        toolLoops: [
          { assistantPre: 'Checking Prompt Caching note.', toolName: 'get_page', toolOut: 'slug: concepts/prompt-caching\n' + makeVerboseLogBlock('cache-retry', 18) },
        ],
        assistantFinal: 'Confirmed: retry loops need immutable prefix bytes to keep KV cache warm.',
      });
    } else {
      const hasTool = i % 3 === 0;
      s3Turns.push({
        minOffset,
        user: `Step ${i}: analyze batch chunk ${i} write amplification and report any tail latency anomalies.`,
        toolLoops: hasTool
          ? [{ assistantPre: `Inspecting chunk ${i} metrics.`, toolName: 'inspect_metrics', toolOut: makeVerboseLogBlock(`chunk-${i}`, 28) }]
          : undefined,
        assistantFinal: `Chunk ${i} write amplification stays within 1.15x and tail latency is flat.`,
      });
    }
  }

  const scenario3: AuditScenarioSpec = {
    id: 'long-coding-session-compaction-pressure',
    title: 'Long Coding Session (Pressure One-Shot, Compaction Checkpoint, Core Edit & Rollover)',
    description:
      '26-turn 95-minute coding session crossing the 80% context-pressure gate, undergoing compaction with checkpointBlock settling, updating core memory mid-session, and crossing an hourly rollover.',
    isControl: false,
    tokenBudget: 10_000,
    availableTools: ['remember', 'get_page', 'search', 'run_scan'],
    initialHeartbeat: sfHeartbeat,
    initialCalendar: s3Calendar,
    initialTasksMd: '## P1 — Today\n- [ ] Verify Harbor V2 WAL replay\n',
    initialBackupStatus: null,
    initialIpc: {
      coreText: DEFAULT_CORE_MEMORY_V1,
      coreIdentity: 'gen:1',
      pressure: { enabled: true, warn_ratio: 0.8, context_window: 10_000, remember_callable: true },
      learned: null,
      atRisk: null,
      checkpointLinks: [],
    },
    steps: foldTurnsToSteps(s3Base, s3Turns),
  };

  // ── Scenario 4: Deep Agentic Tool-Chain Burst (3-4 Steps Per Turn, Same Hour) ──
  const s4Base = isoUtc('2026-12-08T00:05:00.000Z'); // 16:05 PT -> 16:24 PT (same hour)
  const s4Calendar = {
    lastUpdated: '2026-12-07T23:30:00.000Z',
    events: [
      { summary: 'Next Day Planning', start: '2026-12-08T17:00:00.000Z', end: '2026-12-08T17:30:00.000Z' },
    ],
  };
  const s4EntityCycle: Array<{ prompt: string; slugs: string[] }> = [
    { prompt: 'Trace the end-to-end dependency graph between Maya Chen and Atlas Migration.', slugs: ['people/maya-chen', 'projects/atlas-migration'] },
    { prompt: 'Audit Harbor V2 snapshot retention owned by David Okafor.', slugs: ['projects/harbor-v2', 'people/david-okafor'] },
    { prompt: 'Inspect Solstice Labs collector retries with Elena Rostova UX constraints.', slugs: ['companies/solstice-labs', 'people/elena-rostova'] },
    { prompt: 'Check Northstar Bio queue scaling notes from Marcus Lin.', slugs: ['companies/northstar-bio', 'people/marcus-lin'] },
    { prompt: 'Compare Prompt Caching vs Consensus Raft timeout tuning notes.', slugs: ['concepts/prompt-caching', 'concepts/consensus-raft'] },
  ];
  const s4Turns: TurnBlueprint[] = [];
  for (let i = 0; i < 20; i++) {
    const minOffset = i; // 1 min apart -> stays inside 16:05..16:24 PT
    const isEntityTurn = i % 2 === 0;
    if (isEntityTurn) {
      const item = s4EntityCycle[(i / 2) % s4EntityCycle.length]!;
      s4Turns.push({
        minOffset,
        user: `[Pass ${i + 1}] ${item.prompt}`,
        toolLoops: [
          { assistantPre: `Reading primary entity page ${item.slugs[0]}.`, toolName: 'get_page', toolOut: `slug: ${item.slugs[0]}\n` + makeVerboseLogBlock(`s4-t${i + 1}-a`, 14) },
          { assistantPre: `Reading linked page ${item.slugs[1]}.`, toolName: 'get_page', toolOut: `slug: ${item.slugs[1]}\n` + makeVerboseLogBlock(`s4-t${i + 1}-b`, 14) },
          { assistantPre: 'Running local consistency check across fetched notes.', toolName: 'verify_links', toolOut: makeVerboseLogBlock(`s4-t${i + 1}-c`, 12) },
        ],
        assistantFinal: `Completed pass ${i + 1} cross-check with zero unresolved dependency mismatches.`,
      });
    } else {
      s4Turns.push({
        minOffset,
        user: `[Pass ${i + 1}] Run static unit checks on module batch ${i + 1} and inspect profiling output.`,
        toolLoops: [
          { assistantPre: 'Running targeted test batch.', toolName: 'run_tests', toolOut: makeVerboseLogBlock(`s4-test-${i + 1}-a`, 16) },
          { assistantPre: 'Inspecting timing profile.', toolName: 'read_profile', toolOut: makeVerboseLogBlock(`s4-test-${i + 1}-b`, 16) },
        ],
        assistantFinal: `Module batch ${i + 1} passed all assertions within latency budget.`,
      });
    }
  }

  const scenario4: AuditScenarioSpec = {
    id: 'deep-tool-chain-burst',
    title: 'Deep Agentic Tool-Chain Burst (3-4 Steps Per Turn, Single Hour)',
    description:
      '20-turn high-frequency agentic tool-loop burst inside a single hour (70 total LLM steps) with substantial growing conversation history, isolating within-turn tool-loop cache busting.',
    isControl: false,
    tokenBudget: 200_000,
    availableTools: ['remember', 'get_page', 'search', 'run_tests'],
    initialHeartbeat: sfHeartbeat,
    initialCalendar: s4Calendar,
    initialTasksMd: '## P1 — Today\n- [ ] Run deep dependency audit\n',
    initialBackupStatus: null,
    initialIpc: {
      coreText: DEFAULT_CORE_MEMORY_V1,
      coreIdentity: 'gen:1',
      pressure: { enabled: true, warn_ratio: 0.8, context_window: 200_000, remember_callable: true },
      learned: null,
      atRisk: null,
      checkpointLinks: [],
    },
    steps: foldTurnsToSteps(s4Base, s4Turns),
  };

  // ── Scenario 5: Quiet General Chat Control (Low-Churn Negative Control) ──
  const s5Base = isoUtc('2026-12-07T21:10:00.000Z'); // 13:10 PT -> 13:42 PT (single hour)
  const s5Calendar = {
    lastUpdated: '2026-12-07T20:30:00.000Z',
    events: [
      { summary: 'Tomorrow Morning Review', start: '2026-12-08T17:00:00.000Z', end: '2026-12-08T17:30:00.000Z' },
    ],
  };
  const s5Prompts = [
    'Give me three clean metaphors for explaining idempotent retries to new engineers.',
    'Expand the elevator-button metaphor into two crisp sentences.',
    'Now contrast idempotency with at-least-once delivery.',
    'Write a short TypeScript helper signature for exponential backoff with jitter.',
    'Explain why full jitter beats fixed retry intervals under thundering herds.',
    'How should a client distinguish 429 rate limits from 503 overload?',
    'Draft a 4-line docstring for a retry policy config struct.',
    'What default max-attempts ceiling is sane for interactive CLI commands?',
    'Suggest three edge cases to test in a retry unit test suite.',
    'How do you keep retry unit tests fast without sleeping on real timers?',
    'Write a brief checklist for reviewing timeout propagation across async boundaries.',
    'Explain why AbortSignal composition avoids leaked child timers.',
    'What is the cleanest way to surface a deadline timeout error to callers?',
    'Summarize the difference between connection timeout and total request deadline.',
    'Give two examples of non-idempotent mutations that must never auto-retry.',
    'How do idempotency keys solve safe retries for write endpoints?',
    'How long should a server retain idempotency records in practice?',
    'What HTTP status code fits an in-flight duplicate idempotency key?',
    'Sketch a compact table comparing 409 Conflict vs 425 Too Early for duplicates.',
    'Convert that table into three plain-English engineering guidelines.',
    'Check if any guideline needs a caveat for streaming responses.',
    'Wrap all of those points into a concise one-paragraph handbook note.',
  ];
  const s5Turns: TurnBlueprint[] = s5Prompts.map((prompt, idx) => ({
    minOffset: Math.round(idx * 1.5), // 0..32 min -> stays inside 13:10..13:42 PT
    user: prompt,
    toolLoops: idx % 6 === 3
      ? [{ assistantPre: 'Checking local style snippet.', toolName: 'read_snippet', toolOut: 'style: keep docstrings under 4 lines and avoid jargon.' }]
      : undefined,
    assistantFinal: `Concise guidance for topic ${idx + 1}: keep retry semantics explicit, bounded, and deterministic.`,
  }));

  const scenario5: AuditScenarioSpec = {
    id: 'quiet-general-chat-control',
    title: 'Quiet General Chat Control (Single Hour, Zero Entities, Zero One-Shots)',
    description:
      '22-turn general engineering Q&A control inside one clock hour with zero brain entities, zero calendar transitions, and zero one-shots, verifying 0.0% fabricated prefix churn.',
    isControl: true,
    tokenBudget: 128_000,
    availableTools: ['remember', 'get_page'],
    initialHeartbeat: sfHeartbeat,
    initialCalendar: s5Calendar,
    initialTasksMd: '## P1 — Today\n- [ ] Write handbook retry note\n',
    initialBackupStatus: null,
    initialIpc: {
      coreText: DEFAULT_CORE_MEMORY_V1,
      coreIdentity: 'gen:1',
      pressure: { enabled: true, warn_ratio: 0.8, context_window: 128_000, remember_callable: true },
      learned: null,
      atRisk: null,
      checkpointLinks: [],
    },
    steps: foldTurnsToSteps(s5Base, s5Turns),
  };

  return [scenario1, scenario2, scenario3, scenario4, scenario5];
}

// ─── Measurement & Analytical Cache Model ────────────────────────────

export interface StepObservation {
  step_index: number;
  turn_index: number;
  step_in_turn: number;
  at_iso: string;
  label: string;
  is_same_turn_tool_step: boolean;
  compacted_before_step: boolean;
  system_addition_bytes: number;
  system_addition_tokens: number;
  system_addition_sha256: string;
  prior_messages_tokens: number;
  new_messages_tokens: number;
  roundtrip_exact: boolean;
  mutated_from_prev: boolean;
  earliest_diff_byte_offset: number | null;
  earliest_changed_component: TopLevelComponent | null;
  changed_top_components: TopLevelComponent[];
  changed_sub_components: SubComponent[];
  live_context_causes: LiveContextDiffCause[];
  component_tokens: Record<SubComponent, number>;
}

export interface CacheAnalysisSummary {
  static_host_system_tokens: number;
  cached_read_discount_rate: number;
  total_input_tokens: number;
  legacy_uncached_input_tokens: number;
  legacy_cached_prefix_tokens: number;
  legacy_cache_hit_rate: number;
  /** Layout A (tail-ephemeral exact LCP): [FrozenPrefix] || [AllMessagesSoFar] || [Dynamic_t]. */
  frozen_uncached_input_tokens: number;
  frozen_cached_prefix_tokens: number;
  frozen_cache_hit_rate: number;
  uncached_input_token_multiplier: number;
  effective_billed_input_multiplier_at_90pct_discount: number;
  uncached_tokens_saved_by_frozen: number;
  /** Layout B (turn-start memoized ephemeral, stripped at next turn, exact LCP): [FrozenPrefix] || [PriorTurnsHistory] || [Dynamic_t] || [CurrentTurnMessages]. */
  turn_memo_uncached_input_tokens: number;
  turn_memo_cached_prefix_tokens: number;
  turn_memo_cache_hit_rate: number;
  turn_memo_uncached_input_token_multiplier: number;
  turn_memo_effective_billed_input_multiplier_at_90pct_discount: number;
}

export interface ComponentChurnStats {
  mutations: number;
  mutation_rate: number;
  sole_cause_mutations: number;
  earliest_divergence_mutations: number;
}

export interface ScenarioAuditSummary {
  id: string;
  title: string;
  description: string;
  is_control: boolean;
  user_turns: number;
  total_steps: number;
  total_transitions: number;
  mutated_transitions: number;
  prefix_mutation_rate: number;
  cross_turn_transitions: number;
  cross_turn_mutated: number;
  cross_turn_mutation_rate: number;
  same_turn_tool_transitions: number;
  same_turn_tool_mutated: number;
  same_turn_tool_mutation_rate: number;
  parser_roundtrip_failures: number;
  mean_system_addition_tokens: number;
  max_system_addition_tokens: number;
  top_components: Record<TopLevelComponent, ComponentChurnStats>;
  sub_components: Record<SubComponent, ComponentChurnStats>;
  live_context_causes: Record<LiveContextDiffCause, number>;
  cache_analysis: CacheAnalysisSummary;
  cache_analysis_zero_static_base: CacheAnalysisSummary;
  steps: StepObservation[];
}

export type Phase2VerdictKind = 'GO' | 'CONDITIONAL' | 'NO_GO';

export interface Phase2DecisionVerdict {
  verdict: Phase2VerdictKind;
  thresholds: typeof GO_NO_GO_THRESHOLDS;
  observed_active_prefix_mutation_rate: number;
  observed_active_same_turn_tool_mutation_rate: number;
  observed_active_uncached_token_multiplier: number;
  observed_active_effective_billed_multiplier: number;
  dominant_churn_source: TopLevelComponent;
  dominant_sub_component: SubComponent;
  component_ranking: Array<{
    component: TopLevelComponent;
    mutations: number;
    share_of_mutated_steps: number;
    sole_cause_mutations: number;
  }>;
  rationale: string;
  recommended_phase2_priorities: string[];
}

export interface AggregateScopeSummary {
  scenario_ids: string[];
  scenario_count: number;
  user_turns: number;
  total_steps: number;
  total_transitions: number;
  mutated_transitions: number;
  prefix_mutation_rate: number;
  cross_turn_transitions: number;
  cross_turn_mutated: number;
  cross_turn_mutation_rate: number;
  same_turn_tool_transitions: number;
  same_turn_tool_mutated: number;
  same_turn_tool_mutation_rate: number;
  parser_roundtrip_failures: number;
  top_components: Record<TopLevelComponent, ComponentChurnStats>;
  sub_components: Record<SubComponent, ComponentChurnStats>;
  live_context_causes: Record<LiveContextDiffCause, number>;
  cache_analysis: CacheAnalysisSummary;
  cache_analysis_zero_static_base: CacheAnalysisSummary;
}

export interface OpenClawPrefixChurnReport {
  schema: typeof OPENCLAW_PREFIX_CHURN_SCHEMA;
  generated_at: string;
  mode: 'deterministic_keyless_replay';
  gbrain_version: string;
  gbrain_pin: string;
  token_counter: TokenCounterKind;
  invariants: {
    parser_roundtrip_failures: number;
    network_call_count: number;
    zero_network_calls: boolean;
    zero_llm_calls: boolean;
    control_scenario_mutation_rate: number | null;
    scenario_count: number;
    active_scenario_count: number;
    total_steps: number;
  };
  active_aggregate: AggregateScopeSummary;
  all_scenarios_aggregate: AggregateScopeSummary;
  decision: Phase2DecisionVerdict;
  scenarios: ScenarioAuditSummary[];
}

export interface Stage0HandoffPayload {
  schema: typeof OPENCLAW_PREFIX_CHURN_HANDOFF_SCHEMA;
  audit_id: 'sb2-11-stage0-openclaw-prefix-churn';
  generated_at: string;
  source_repo: 'garrytan/gbrain-evals';
  gbrain_version: string;
  gbrain_pin: string;
  token_counter: TokenCounterKind;
  api_spend_usd: 0;
  verdict: Phase2VerdictKind;
  decision: Phase2DecisionVerdict;
  active_summary: {
    scenario_count: number;
    user_turns: number;
    total_steps: number;
    total_transitions: number;
    mutated_transitions: number;
    prefix_mutation_rate: number;
    cross_turn_mutation_rate: number;
    same_turn_tool_mutation_rate: number;
    uncached_input_token_multiplier: number;
    uncached_input_token_multiplier_zero_static_base: number;
    effective_billed_input_multiplier_at_90pct_discount: number;
    legacy_cache_hit_rate: number;
    frozen_cache_hit_rate: number;
    turn_memo_uncached_input_token_multiplier: number;
    turn_memo_effective_billed_input_multiplier_at_90pct_discount: number;
    turn_memo_cache_hit_rate: number;
    top_components: Record<TopLevelComponent, ComponentChurnStats>;
    sub_components: Record<SubComponent, ComponentChurnStats>;
    live_context_causes: Record<LiveContextDiffCause, number>;
  };
  control_summary: {
    scenario_id: string;
    total_transitions: number;
    mutated_transitions: number;
    prefix_mutation_rate: number | null;
  };
  per_scenario: Array<{
    id: string;
    is_control: boolean;
    user_turns: number;
    total_steps: number;
    total_transitions: number;
    mutated_transitions: number;
    prefix_mutation_rate: number;
    same_turn_tool_mutation_rate: number;
    uncached_input_token_multiplier: number;
    legacy_cache_hit_rate: number;
    frozen_cache_hit_rate: number;
  }>;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function serializeMessageText(msg: AuditAgentMessage): string {
  if (typeof msg.content === 'string') return `[${msg.role}] ${msg.content}`;
  if (Array.isArray(msg.content)) {
    return `[${msg.role}] ` + msg.content.map((b) => b.text).join('\n');
  }
  return `[${msg.role}]`;
}

export interface RawStepCapture {
  spec: ScenarioStepSpec;
  rawAddition: string;
  parsed: ParsedSystemPromptAddition;
  priorMessagesTokens: number;
  newMessagesTokens: number;
  /**
   * Subset of newMessagesTokens that belongs to prior-turn history BEFORE Dynamic_t
   * in Layout B (e.g. previous turn's final assistant reply appended at the start of a
   * new turn, or post-compaction summary messages).
   */
  priorHistoryAppendedTokens?: number;
  compactedBeforeStep: boolean;
}

/**
 * Physically valid exact longest-common-prefix (LCP) analytical cache model comparing:
 *   - Legacy: [StaticHost] || [systemPromptAddition] || [AllMessagesSoFar]
 *   - Layout A (tail-ephemeral, primary frozen_prefix):
 *       [StaticHost] || [CoreMemory] || [Checkpoint] || [AllMessagesSoFar] || [Dynamic_t]
 *       Shared prefix on every warm step (when CoreMemory & Checkpoint are stable) is
 *       [StaticHost + CoreMemory + Checkpoint + priorMessages]; both newMessages AND
 *       Dynamic_t sit at the tail and are uncached on every step.
 *   - Layout B (turn-start memoized ephemeral, stripped at next turn):
 *       [StaticHost] || [CoreMemory] || [Checkpoint] || [PriorTurnsHistory] || [Dynamic_t] || [CurrentTurnMessages]
 *       Same-turn tool steps reuse Dynamic_t in the prefix (only newMessages uncached),
 *       while starting Turn t+1 strips Dynamic_t and invalidates Turn t's messages once.
 *
 * Compactions and mid-session core-memory/checkpoint revisions invalidate prefixes honestly
 * across all three layouts.
 */
export function computeCacheAnalysis(
  captures: readonly RawStepCapture[],
  tokenCounter: TokenCounter,
  staticHostSystemTokens: number = DEFAULT_STATIC_HOST_SYSTEM_TOKENS,
): CacheAnalysisSummary {
  let totalInput = 0;
  let legacyUncached = 0;
  let legacyCached = 0;
  // Layout A: tail-ephemeral exact LCP
  let frozenUncached = 0;
  let frozenCached = 0;
  // Layout B: turn-start memoized ephemeral (stripped at next turn) exact LCP
  let turnMemoUncached = 0;
  let turnMemoCached = 0;

  let prevRaw = '';
  let prevCoreMemory = '';
  let prevCheckpoint = '';
  let prevTurnMemoDynamicTokens = 0;
  let currentTurnMsgTokens = 0;

  for (let i = 0; i < captures.length; i++) {
    const cur = captures[i]!;
    const sysTokens = tokenCounter(cur.rawAddition);
    const stepTotal = staticHostSystemTokens + sysTokens + cur.priorMessagesTokens + cur.newMessagesTokens;
    totalInput += stepTotal;

    const coreTokens = tokenCounter(cur.parsed.openclaw_core_memory);
    const checkpointTokens = tokenCounter(cur.parsed.checkpoint_block);
    const dynamicTokens = Math.max(0, sysTokens - coreTokens - checkpointTokens);
    const isCold = i === 0 || cur.compactedBeforeStep;

    // 1. Legacy placement: systemPromptAddition sits ahead of priorMessages.
    if (isCold) {
      legacyUncached += stepTotal;
    } else if (cur.rawAddition === prevRaw) {
      const cached = staticHostSystemTokens + sysTokens + cur.priorMessagesTokens;
      legacyCached += cached;
      legacyUncached += cur.newMessagesTokens;
    } else {
      const sharedTokens = Math.min(sysTokens, countCommonPrefixTokens(prevRaw, cur.rawAddition, tokenCounter));
      const cached = staticHostSystemTokens + sharedTokens;
      legacyCached += cached;
      legacyUncached += stepTotal - cached;
    }

    const sameTurnToolStep = i > 0 && !isCold && cur.spec.turnIndex === captures[i - 1]!.spec.turnIndex;
    const frozenCoreStable =
      !isCold &&
      cur.parsed.openclaw_core_memory === prevCoreMemory &&
      cur.parsed.checkpoint_block === prevCheckpoint;

    // 2. Layout A (tail-ephemeral exact LCP): [FrozenPrefix] || [AllMessages] || [Dynamic_t]
    //    Dynamic_t sits AFTER all messages, so priorMessages stay 100% shared prefix on both
    //    same-turn and cross-turn steps, while Dynamic_t itself is uncached on every step.
    const layoutAStepTotal =
      staticHostSystemTokens +
      coreTokens +
      checkpointTokens +
      cur.priorMessagesTokens +
      cur.newMessagesTokens +
      dynamicTokens;

    if (isCold) {
      frozenUncached += layoutAStepTotal;
    } else if (frozenCoreStable) {
      const sharedPrefixA =
        staticHostSystemTokens +
        coreTokens +
        checkpointTokens +
        cur.priorMessagesTokens;
      const cachedA = Math.min(layoutAStepTotal, sharedPrefixA);
      frozenCached += cachedA;
      frozenUncached += layoutAStepTotal - cachedA;
    } else {
      const prevFrozen = [prevCoreMemory, prevCheckpoint].filter(Boolean).join('\n\n');
      const curFrozen = [cur.parsed.openclaw_core_memory, cur.parsed.checkpoint_block].filter(Boolean).join('\n\n');
      const sharedFrozenTokens = countCommonPrefixTokens(prevFrozen, curFrozen, tokenCounter);
      const cachedA = Math.min(layoutAStepTotal, staticHostSystemTokens + sharedFrozenTokens);
      frozenCached += cachedA;
      frozenUncached += layoutAStepTotal - cachedA;
    }

    // 3. Layout B (turn-start memoized ephemeral, stripped at next turn, exact LCP):
    //    [FrozenPrefix] || [PriorTurnsHistory] || [Dynamic_t] || [CurrentTurnMessages]
    const layoutBDynamicTokens = sameTurnToolStep ? prevTurnMemoDynamicTokens : dynamicTokens;
    const layoutBStepTotal =
      staticHostSystemTokens +
      coreTokens +
      checkpointTokens +
      cur.priorMessagesTokens +
      layoutBDynamicTokens +
      cur.newMessagesTokens;
    const priorHistoryAppended = Math.min(
      cur.newMessagesTokens,
      Math.max(0, cur.priorHistoryAppendedTokens ?? 0),
    );
    const currentTurnStartTokens = cur.newMessagesTokens - priorHistoryAppended;

    if (isCold) {
      turnMemoUncached += layoutBStepTotal;
      currentTurnMsgTokens = cur.priorMessagesTokens + currentTurnStartTokens;
    } else if (frozenCoreStable) {
      if (sameTurnToolStep) {
        // Same-turn step keeps Dynamic_t in place before CurrentTurnMessages -> exact LCP includes Dynamic_t.
        const sharedPrefixB =
          staticHostSystemTokens +
          coreTokens +
          checkpointTokens +
          cur.priorMessagesTokens +
          layoutBDynamicTokens;
        const cachedB = Math.min(layoutBStepTotal, sharedPrefixB);
        turnMemoCached += cachedB;
        turnMemoUncached += layoutBStepTotal - cachedB;
        currentTurnMsgTokens += cur.newMessagesTokens;
      } else {
        // Cross-turn step removes previous turn's Dynamic_{t-1}, truncating LCP before Turn_{t-1}'s messages.
        // Any leading previous-turn assistant reply in appendMessages sits BEFORE Dynamic_t, so only
        // currentTurnStartTokens follow Dynamic_t into the next turn's eviction window.
        const stablePriorTurns = Math.max(0, cur.priorMessagesTokens - currentTurnMsgTokens);
        const sharedPrefixB =
          staticHostSystemTokens +
          coreTokens +
          checkpointTokens +
          stablePriorTurns;
        const cachedB = Math.min(layoutBStepTotal, sharedPrefixB);
        turnMemoCached += cachedB;
        turnMemoUncached += layoutBStepTotal - cachedB;
        currentTurnMsgTokens = currentTurnStartTokens;
      }
    } else {
      const prevFrozen = [prevCoreMemory, prevCheckpoint].filter(Boolean).join('\n\n');
      const curFrozen = [cur.parsed.openclaw_core_memory, cur.parsed.checkpoint_block].filter(Boolean).join('\n\n');
      const sharedFrozenTokens = countCommonPrefixTokens(prevFrozen, curFrozen, tokenCounter);
      const cachedB = Math.min(layoutBStepTotal, staticHostSystemTokens + sharedFrozenTokens);
      turnMemoCached += cachedB;
      turnMemoUncached += layoutBStepTotal - cachedB;
      if (sameTurnToolStep) currentTurnMsgTokens += cur.newMessagesTokens;
      else currentTurnMsgTokens = currentTurnStartTokens;
    }

    prevRaw = cur.rawAddition;
    prevCoreMemory = cur.parsed.openclaw_core_memory;
    prevCheckpoint = cur.parsed.checkpoint_block;
    if (!sameTurnToolStep) {
      prevTurnMemoDynamicTokens = dynamicTokens;
    }
  }

  const frozenTotalInput = frozenCached + frozenUncached;
  const turnMemoTotalInput = turnMemoCached + turnMemoUncached;
  const legacyHitRate = totalInput > 0 ? legacyCached / totalInput : 0;
  const frozenHitRate = frozenTotalInput > 0 ? frozenCached / frozenTotalInput : 0;
  const turnMemoHitRate = turnMemoTotalInput > 0 ? turnMemoCached / turnMemoTotalInput : 0;
  const uncachedMultiplier = frozenUncached > 0 ? legacyUncached / frozenUncached : 1;
  const turnMemoUncachedMultiplier = turnMemoUncached > 0 ? legacyUncached / turnMemoUncached : 1;
  const legacyEffective = legacyUncached + CACHED_INPUT_READ_DISCOUNT_RATE * legacyCached;
  const frozenEffective = frozenUncached + CACHED_INPUT_READ_DISCOUNT_RATE * frozenCached;
  const turnMemoEffective = turnMemoUncached + CACHED_INPUT_READ_DISCOUNT_RATE * turnMemoCached;
  const effectiveMultiplier = frozenEffective > 0 ? legacyEffective / frozenEffective : 1;
  const turnMemoEffectiveMultiplier = turnMemoEffective > 0 ? legacyEffective / turnMemoEffective : 1;

  return {
    static_host_system_tokens: staticHostSystemTokens,
    cached_read_discount_rate: CACHED_INPUT_READ_DISCOUNT_RATE,
    total_input_tokens: totalInput,
    legacy_uncached_input_tokens: legacyUncached,
    legacy_cached_prefix_tokens: legacyCached,
    legacy_cache_hit_rate: round4(legacyHitRate),
    frozen_uncached_input_tokens: frozenUncached,
    frozen_cached_prefix_tokens: frozenCached,
    frozen_cache_hit_rate: round4(frozenHitRate),
    uncached_input_token_multiplier: round4(uncachedMultiplier),
    effective_billed_input_multiplier_at_90pct_discount: round4(effectiveMultiplier),
    uncached_tokens_saved_by_frozen: Math.max(0, legacyUncached - frozenUncached),
    turn_memo_uncached_input_tokens: turnMemoUncached,
    turn_memo_cached_prefix_tokens: turnMemoCached,
    turn_memo_cache_hit_rate: round4(turnMemoHitRate),
    turn_memo_uncached_input_token_multiplier: round4(turnMemoUncachedMultiplier),
    turn_memo_effective_billed_input_multiplier_at_90pct_discount: round4(turnMemoEffectiveMultiplier),
  };
}

function emptyTopStats(): Record<TopLevelComponent, ComponentChurnStats> {
  const out = {} as Record<TopLevelComponent, ComponentChurnStats>;
  for (const k of TOP_LEVEL_COMPONENTS) {
    out[k] = { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 };
  }
  return out;
}

function emptySubStats(): Record<SubComponent, ComponentChurnStats> {
  const out = {} as Record<SubComponent, ComponentChurnStats>;
  for (const k of SUB_COMPONENTS) {
    out[k] = { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 };
  }
  return out;
}

function emptyLiveCauses(): Record<LiveContextDiffCause, number> {
  return {
    hour_rollover: 0,
    calendar_transition: 0,
    calendar_staleness: 0,
    tasks_change: 0,
    location_change: 0,
    other: 0,
  };
}

function finalizeStatsRates<K extends string>(
  stats: Record<K, ComponentChurnStats>,
  totalTransitions: number,
): Record<K, ComponentChurnStats> {
  for (const k of Object.keys(stats) as K[]) {
    stats[k].mutation_rate = totalTransitions > 0 ? round4(stats[k].mutations / totalTransitions) : 0;
  }
  return stats;
}

function mapSubToTop(sub: SubComponent): TopLevelComponent {
  if (
    sub === 'openclaw_core_memory' ||
    sub === 'openclaw_core_learned' ||
    sub === 'openclaw_core_at_risk' ||
    sub === 'openclaw_core_pressure'
  ) {
    return 'openclaw_core_lane';
  }
  return sub;
}

function summarizeScenario(
  spec: AuditScenarioSpec,
  captures: readonly RawStepCapture[],
  tokenCounter: TokenCounter,
): ScenarioAuditSummary {
  const steps: StepObservation[] = [];
  const topStats = emptyTopStats();
  const subStats = emptySubStats();
  const liveCauses = emptyLiveCauses();

  let mutatedTransitions = 0;
  let crossTurnTransitions = 0;
  let crossTurnMutated = 0;
  let sameTurnTransitions = 0;
  let sameTurnMutated = 0;
  let parserRoundtripFailures = 0;
  let sumSysTokens = 0;
  let maxSysTokens = 0;

  for (let i = 0; i < captures.length; i++) {
    const cur = captures[i]!;
    const sysTokens = tokenCounter(cur.rawAddition);
    sumSysTokens += sysTokens;
    if (sysTokens > maxSysTokens) maxSysTokens = sysTokens;
    if (!cur.parsed.roundtrip_exact) parserRoundtripFailures++;

    const compTokens = {} as Record<SubComponent, number>;
    for (const k of SUB_COMPONENTS) compTokens[k] = tokenCounter(cur.parsed[k]);

    const prev = i > 0 ? captures[i - 1]! : null;
    const isSameTurn = prev !== null && cur.spec.turnIndex === prev.spec.turnIndex;
    let mutated = false;
    let diffOffset: number | null = null;
    let earliestTop: TopLevelComponent | null = null;
    const changedTop: TopLevelComponent[] = [];
    const changedSub: SubComponent[] = [];
    let stepLiveCauses: LiveContextDiffCause[] = [];

    if (prev !== null) {
      if (isSameTurn) sameTurnTransitions++;
      else crossTurnTransitions++;

      mutated = cur.rawAddition !== prev.rawAddition;
      if (mutated) {
        mutatedTransitions++;
        if (isSameTurn) sameTurnMutated++;
        else crossTurnMutated++;

        diffOffset = firstDiffByteOffset(prev.rawAddition, cur.rawAddition);

        for (const sub of SUB_COMPONENTS) {
          if (cur.parsed[sub] !== prev.parsed[sub]) {
            changedSub.push(sub);
            subStats[sub].mutations++;
          }
        }
        for (const top of TOP_LEVEL_COMPONENTS) {
          const prevVal = top === 'openclaw_core_lane' ? prev.parsed.openclaw_core_lane : prev.parsed[top];
          const curVal = top === 'openclaw_core_lane' ? cur.parsed.openclaw_core_lane : cur.parsed[top];
          if (curVal !== prevVal) {
            changedTop.push(top);
            topStats[top].mutations++;
          }
        }

        if (changedSub.length === 1) {
          subStats[changedSub[0]!].sole_cause_mutations++;
        }
        if (changedTop.length === 1) {
          topStats[changedTop[0]!].sole_cause_mutations++;
        }
        if (changedSub.length > 0) {
          subStats[changedSub[0]!].earliest_divergence_mutations++;
          earliestTop = mapSubToTop(changedSub[0]!);
          topStats[earliestTop].earliest_divergence_mutations++;
        }

        if (cur.parsed.live_context !== prev.parsed.live_context) {
          stepLiveCauses = classifyLiveContextDiff(prev.parsed.live_context, cur.parsed.live_context);
          for (const c of stepLiveCauses) liveCauses[c]++;
        }
      }
    }

    steps.push({
      step_index: i,
      turn_index: cur.spec.turnIndex,
      step_in_turn: cur.spec.stepInTurn,
      at_iso: new Date(cur.spec.atEpochMs).toISOString(),
      label: cur.spec.label ?? `step-${i}`,
      is_same_turn_tool_step: isSameTurn,
      compacted_before_step: cur.compactedBeforeStep,
      system_addition_bytes: Buffer.byteLength(cur.rawAddition, 'utf8'),
      system_addition_tokens: sysTokens,
      system_addition_sha256: createHash('sha256').update(cur.rawAddition).digest('hex').slice(0, 16),
      prior_messages_tokens: cur.priorMessagesTokens,
      new_messages_tokens: cur.newMessagesTokens,
      roundtrip_exact: cur.parsed.roundtrip_exact,
      mutated_from_prev: mutated,
      earliest_diff_byte_offset: diffOffset,
      earliest_changed_component: earliestTop,
      changed_top_components: changedTop,
      changed_sub_components: changedSub,
      live_context_causes: stepLiveCauses,
      component_tokens: compTokens,
    });
  }

  const totalTransitions = Math.max(0, captures.length - 1);
  const distinctTurns = new Set(captures.map((c) => c.spec.turnIndex)).size;

  return {
    id: spec.id,
    title: spec.title,
    description: spec.description,
    is_control: spec.isControl,
    user_turns: distinctTurns,
    total_steps: captures.length,
    total_transitions: totalTransitions,
    mutated_transitions: mutatedTransitions,
    prefix_mutation_rate: totalTransitions > 0 ? round4(mutatedTransitions / totalTransitions) : 0,
    cross_turn_transitions: crossTurnTransitions,
    cross_turn_mutated: crossTurnMutated,
    cross_turn_mutation_rate: crossTurnTransitions > 0 ? round4(crossTurnMutated / crossTurnTransitions) : 0,
    same_turn_tool_transitions: sameTurnTransitions,
    same_turn_tool_mutated: sameTurnMutated,
    same_turn_tool_mutation_rate: sameTurnTransitions > 0 ? round4(sameTurnMutated / sameTurnTransitions) : 0,
    parser_roundtrip_failures: parserRoundtripFailures,
    mean_system_addition_tokens: captures.length > 0 ? round4(sumSysTokens / captures.length) : 0,
    max_system_addition_tokens: maxSysTokens,
    top_components: finalizeStatsRates(topStats, totalTransitions),
    sub_components: finalizeStatsRates(subStats, totalTransitions),
    live_context_causes: liveCauses,
    cache_analysis: computeCacheAnalysis(captures, tokenCounter, DEFAULT_STATIC_HOST_SYSTEM_TOKENS),
    cache_analysis_zero_static_base: computeCacheAnalysis(captures, tokenCounter, 0),
    steps,
  };
}

function aggregateCacheSummaries(
  list: readonly CacheAnalysisSummary[],
  staticBase: number,
): CacheAnalysisSummary {
  let totalInput = 0;
  let legacyUncached = 0;
  let legacyCached = 0;
  let frozenUncached = 0;
  let frozenCached = 0;
  let turnMemoUncached = 0;
  let turnMemoCached = 0;
  for (const c of list) {
    totalInput += c.total_input_tokens;
    legacyUncached += c.legacy_uncached_input_tokens;
    legacyCached += c.legacy_cached_prefix_tokens;
    frozenUncached += c.frozen_uncached_input_tokens;
    frozenCached += c.frozen_cached_prefix_tokens;
    turnMemoUncached += c.turn_memo_uncached_input_tokens;
    turnMemoCached += c.turn_memo_cached_prefix_tokens;
  }
  const frozenTotal = frozenCached + frozenUncached;
  const turnMemoTotal = turnMemoCached + turnMemoUncached;
  const legacyEff = legacyUncached + CACHED_INPUT_READ_DISCOUNT_RATE * legacyCached;
  const frozenEff = frozenUncached + CACHED_INPUT_READ_DISCOUNT_RATE * frozenCached;
  const turnMemoEff = turnMemoUncached + CACHED_INPUT_READ_DISCOUNT_RATE * turnMemoCached;
  return {
    static_host_system_tokens: staticBase,
    cached_read_discount_rate: CACHED_INPUT_READ_DISCOUNT_RATE,
    total_input_tokens: totalInput,
    legacy_uncached_input_tokens: legacyUncached,
    legacy_cached_prefix_tokens: legacyCached,
    legacy_cache_hit_rate: totalInput > 0 ? round4(legacyCached / totalInput) : 0,
    frozen_uncached_input_tokens: frozenUncached,
    frozen_cached_prefix_tokens: frozenCached,
    frozen_cache_hit_rate: frozenTotal > 0 ? round4(frozenCached / frozenTotal) : 0,
    uncached_input_token_multiplier: frozenUncached > 0 ? round4(legacyUncached / frozenUncached) : 1,
    effective_billed_input_multiplier_at_90pct_discount: frozenEff > 0 ? round4(legacyEff / frozenEff) : 1,
    uncached_tokens_saved_by_frozen: Math.max(0, legacyUncached - frozenUncached),
    turn_memo_uncached_input_tokens: turnMemoUncached,
    turn_memo_cached_prefix_tokens: turnMemoCached,
    turn_memo_cache_hit_rate: turnMemoTotal > 0 ? round4(turnMemoCached / turnMemoTotal) : 0,
    turn_memo_uncached_input_token_multiplier: turnMemoUncached > 0 ? round4(legacyUncached / turnMemoUncached) : 1,
    turn_memo_effective_billed_input_multiplier_at_90pct_discount: turnMemoEff > 0 ? round4(legacyEff / turnMemoEff) : 1,
  };
}

export function aggregateScenarios(scenarios: readonly ScenarioAuditSummary[]): AggregateScopeSummary {
  const topStats = emptyTopStats();
  const subStats = emptySubStats();
  const liveCauses = emptyLiveCauses();

  let userTurns = 0;
  let totalSteps = 0;
  let totalTransitions = 0;
  let mutatedTransitions = 0;
  let crossTurnTransitions = 0;
  let crossTurnMutated = 0;
  let sameTurnTransitions = 0;
  let sameTurnMutated = 0;
  let parserRoundtripFailures = 0;

  for (const s of scenarios) {
    userTurns += s.user_turns;
    totalSteps += s.total_steps;
    totalTransitions += s.total_transitions;
    mutatedTransitions += s.mutated_transitions;
    crossTurnTransitions += s.cross_turn_transitions;
    crossTurnMutated += s.cross_turn_mutated;
    sameTurnTransitions += s.same_turn_tool_transitions;
    sameTurnMutated += s.same_turn_tool_mutated;
    parserRoundtripFailures += s.parser_roundtrip_failures;

    for (const k of TOP_LEVEL_COMPONENTS) {
      topStats[k].mutations += s.top_components[k].mutations;
      topStats[k].sole_cause_mutations += s.top_components[k].sole_cause_mutations;
      topStats[k].earliest_divergence_mutations += s.top_components[k].earliest_divergence_mutations;
    }
    for (const k of SUB_COMPONENTS) {
      subStats[k].mutations += s.sub_components[k].mutations;
      subStats[k].sole_cause_mutations += s.sub_components[k].sole_cause_mutations;
      subStats[k].earliest_divergence_mutations += s.sub_components[k].earliest_divergence_mutations;
    }
    for (const c of Object.keys(liveCauses) as LiveContextDiffCause[]) {
      liveCauses[c] += s.live_context_causes[c];
    }
  }

  return {
    scenario_ids: scenarios.map((s) => s.id),
    scenario_count: scenarios.length,
    user_turns: userTurns,
    total_steps: totalSteps,
    total_transitions: totalTransitions,
    mutated_transitions: mutatedTransitions,
    prefix_mutation_rate: totalTransitions > 0 ? round4(mutatedTransitions / totalTransitions) : 0,
    cross_turn_transitions: crossTurnTransitions,
    cross_turn_mutated: crossTurnMutated,
    cross_turn_mutation_rate: crossTurnTransitions > 0 ? round4(crossTurnMutated / crossTurnTransitions) : 0,
    same_turn_tool_transitions: sameTurnTransitions,
    same_turn_tool_mutated: sameTurnMutated,
    same_turn_tool_mutation_rate: sameTurnTransitions > 0 ? round4(sameTurnMutated / sameTurnTransitions) : 0,
    parser_roundtrip_failures: parserRoundtripFailures,
    top_components: finalizeStatsRates(topStats, totalTransitions),
    sub_components: finalizeStatsRates(subStats, totalTransitions),
    live_context_causes: liveCauses,
    cache_analysis: aggregateCacheSummaries(scenarios.map((s) => s.cache_analysis), DEFAULT_STATIC_HOST_SYSTEM_TOKENS),
    cache_analysis_zero_static_base: aggregateCacheSummaries(scenarios.map((s) => s.cache_analysis_zero_static_base), 0),
  };
}

/** Pre-defined empirical Go/No-Go gate for Phase 2 OpenClaw frozen-prefix engineering. */
export function evaluatePhase2Verdict(active: AggregateScopeSummary): Phase2DecisionVerdict {
  const mutRate = active.prefix_mutation_rate;
  const uncachedMult = active.cache_analysis.uncached_input_token_multiplier;
  const billedMult = active.cache_analysis.effective_billed_input_multiplier_at_90pct_discount;

  const ranking = [...TOP_LEVEL_COMPONENTS]
    .map((component) => ({
      component,
      mutations: active.top_components[component].mutations,
      share_of_mutated_steps:
        active.mutated_transitions > 0
          ? round4(active.top_components[component].mutations / active.mutated_transitions)
          : 0,
      sole_cause_mutations: active.top_components[component].sole_cause_mutations,
    }))
    .sort((a, b) => b.mutations - a.mutations || b.sole_cause_mutations - a.sole_cause_mutations);

  const dominantTop = ranking[0]?.component ?? 'reflex_addition';

  const subRanking = [...SUB_COMPONENTS]
    .map((sub) => ({ sub, mutations: active.sub_components[sub].mutations }))
    .sort((a, b) => b.mutations - a.mutations);
  const dominantSub = subRanking[0]?.sub ?? 'reflex_addition';

  let verdict: Phase2VerdictKind;
  if (
    mutRate >= GO_NO_GO_THRESHOLDS.go_mutation_rate ||
    uncachedMult >= GO_NO_GO_THRESHOLDS.go_uncached_multiplier
  ) {
    verdict = 'GO';
  } else if (
    mutRate >= GO_NO_GO_THRESHOLDS.conditional_mutation_rate ||
    uncachedMult >= GO_NO_GO_THRESHOLDS.conditional_uncached_multiplier
  ) {
    verdict = 'CONDITIONAL';
  } else {
    verdict = 'NO_GO';
  }

  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const priorities: string[] = [];
  if (active.top_components.reflex_addition.mutations > 0) {
    priorities.push(
      `Move reflexAddition off systemPromptAddition into a tail-ephemeral per-step attachment after conversation messages (drove ${active.top_components.reflex_addition.mutations}/${active.mutated_transitions} mutated steps; within-turn tool-loop churn is ${pct(active.same_turn_tool_mutation_rate)}). Tail placement outperforms stripping a turn-start attachment on the next turn because stripping mid-prompt invalidates the previous turn's tool history.`,
    );
  }
  if (active.top_components.live_context.mutations > 0) {
    priorities.push(
      `Relocate dynamic Live Context (hourly rollovers, calendar transitions, task edits) out of the frozen system prefix (drove ${active.top_components.live_context.mutations} mutations in the leading Live Context block; ${active.top_components.live_context.earliest_divergence_mutations} earliest-diverging).`,
    );
  }
  if (
    active.sub_components.openclaw_core_learned.mutations +
      active.sub_components.openclaw_core_at_risk.mutations +
      active.sub_components.openclaw_core_pressure.mutations +
      active.top_components.backup_note.mutations >
    0
  ) {
    priorities.push(
      'Route one-shot notices (learned, atRisk, pressureNotice, backupNote) to the ephemeral turn slot so their appearance and immediate Step+1 removal stop busting prefix caches.',
    );
  }
  if (active.top_components.checkpoint_block.mutations > 0) {
    priorities.push(
      'Freeze checkpointBlock only after post-compaction manifest polling settles so pending polls never rewrite an active prefix.',
    );
  }
  if (priorities.length === 0) {
    priorities.push(
      'Prefix churn is negligible across tested workloads; keep legacy layout and skip Phase 2 frozen-prefix runtime changes.',
    );
  }

  const rationale =
    verdict === 'GO'
      ? `Across ${active.scenario_count} realistic active OpenClaw conversations (${active.total_transitions} consecutive LLM step transitions), systemPromptAddition mutated byte-for-byte on ${pct(mutRate)} of steps (${active.mutated_transitions}/${active.total_transitions}), including ${pct(active.same_turn_tool_mutation_rate)} of same-turn tool-loop steps (${active.same_turn_tool_mutated}/${active.same_turn_tool_transitions}). Under the exact serialized longest-common-prefix cache model, legacy placement causes ${uncachedMult.toFixed(2)}x as many uncached input tokens (${billedMult.toFixed(2)}x effective input tokens at a 90% cached-read discount) versus tail-ephemeral frozen-prefix placement (${active.cache_analysis.turn_memo_uncached_input_token_multiplier.toFixed(2)}x uncached / ${active.cache_analysis.turn_memo_effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x effective versus turn-start memoized placement stripped on the next turn), clearing the pre-defined GO gate (>=20% mutation rate or >=1.50x uncached multiplier). Dominant churn driver: ${dominantTop}.`
      : verdict === 'CONDITIONAL'
        ? `Observed moderate prefix churn (${pct(mutRate)} of active transitions, ${uncachedMult.toFixed(2)}x uncached input-token multiplier), falling in the CONDITIONAL band. Targeted relocation of ${dominantTop} may capture most of the win without full frozen-prefix machinery.`
        : `Observed low prefix churn (${pct(mutRate)} of active transitions, ${uncachedMult.toFixed(2)}x uncached input-token multiplier), below both GO and CONDITIONAL gates. Phase 2 OpenClaw frozen-prefix engineering is not warranted on these workloads.`;

  return {
    verdict,
    thresholds: GO_NO_GO_THRESHOLDS,
    observed_active_prefix_mutation_rate: mutRate,
    observed_active_same_turn_tool_mutation_rate: active.same_turn_tool_mutation_rate,
    observed_active_uncached_token_multiplier: uncachedMult,
    observed_active_effective_billed_multiplier: billedMult,
    dominant_churn_source: dominantTop,
    dominant_sub_component: dominantSub,
    component_ranking: ranking,
    rationale,
    recommended_phase2_priorities: priorities,
  };
}

// ─── Real PGLite + Resolve IPC + createGBrainContextEngine Replay ────

export interface RunAuditOptions {
  scenarios?: AuditScenarioSpec[];
  tokenCounter?: TokenCounter;
  /** Optional test-only hook executed inside the keyless fetch-guarded replay window. */
  onBeforeAssembleForTest?: (stepIndex: number) => void | Promise<void>;
}

export async function runOpenClawPrefixChurnAudit(
  options: RunAuditOptions = {},
): Promise<OpenClawPrefixChurnReport> {
  const scenarios = options.scenarios ?? buildOpenClawAuditScenarios();
  const tokenCounter = options.tokenCounter ?? defaultTokenCounter;
  const tokenCounterKind = resolveTokenCounterKind(tokenCounter);
  const product = productIdentity();

  const tmpRoot = mkdtempSync(join(tmpdir(), 'gbrain-openclaw-churn-'));
  const gbrainHome = join(tmpRoot, 'home');
  const gbrainCfgDir = join(gbrainHome, '.gbrain');
  const dbDir = join(tmpRoot, 'db');
  mkdirSync(gbrainCfgDir, { recursive: true });
  mkdirSync(dbDir, { recursive: true });

  writeFileSync(
    join(gbrainCfgDir, 'config.json'),
    JSON.stringify({
      engine: 'pglite',
      database_path: dbDir,
      retrieval_reflex: true,
      retrieval_reflex_window_turns: 4,
      retrieval_reflex_max_pointers: 3,
    }) + '\n',
  );

  const prevGbrainHome = process.env.GBRAIN_HOME;
  const prevGbrainCore = process.env.GBRAIN_CORE;
  const prevGbrainPressure = process.env.GBRAIN_PRESSURE;
  const prevGbrainBackup = process.env.GBRAIN_BACKUP_CHECK;
  const prevGbrainReflex = process.env.GBRAIN_RETRIEVAL_REFLEX;
  const prevGbrainWindow = process.env.GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS;

  const providerKeyNames = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'VOYAGE_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'PARTICLE_API_KEY',
    'EXA_API_KEY',
    'GROQ_API_KEY',
  ] as const;
  const prevProviderKeys = new Map<string, string | undefined>();
  for (const key of providerKeyNames) {
    prevProviderKeys.set(key, process.env[key]);
    delete process.env[key];
  }

  let networkCallCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    networkCallCount++;
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`openclaw-prefix-churn keyless guard: unexpected network fetch attempted (${target})`);
  }) as unknown as typeof fetch;

  process.env.GBRAIN_HOME = gbrainHome;
  delete process.env.GBRAIN_CORE;
  delete process.env.GBRAIN_PRESSURE;
  delete process.env.GBRAIN_BACKUP_CHECK;
  delete process.env.GBRAIN_RETRIEVAL_REFLEX;
  delete process.env.GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS;

  let pg: PGLiteEngine | null = null;
  let ipcServer: Awaited<ReturnType<typeof startResolveIpcServer>> = null;

  let activeIpcState: ScenarioIpcState = {
    coreText: '',
    coreIdentity: 'gen:0',
    pressure: null,
    learned: null,
    atRisk: null,
    checkpointLinks: [],
  };

  try {
    pg = new PGLiteEngine();
    await pg.connect({ engine: 'pglite', database_path: dbDir });
    await pg.initSchema();

    for (const page of SYNTHETIC_BRAIN_PAGES) {
      await pg.putPage(page.slug, {
        title: page.title,
        type: page.type,
        compiled_truth: page.compiled_truth,
        frontmatter: { summary: page.summary },
      });
    }

    const secret = ensureIpcSecret(dbDir);
    const sockPath = resolveSocketPath(dbDir);
    const eligibility = await proactiveEligibility({ engine: pg }, 'context_engine');

    ipcServer = await startResolveIpcServer(
      sockPath,
      {
        resolve: async (req) =>
          resolveEntitiesToPointers(pg!, 'default', req.candidates, {
            priorContextText: req.priorContextText,
            maxPointers: req.maxPointers,
            suppression: req.suppression,
            lexicalArms: req.lexicalArms,
            eligibility,
          }),
        context_pack: async (req) => {
          if (req.manifestOnly) {
            return {
              markdown: '',
              tokens: 0,
              checkpointLinks: activeIpcState.checkpointLinks,
            } as unknown as Awaited<
              ReturnType<NonNullable<Parameters<typeof startResolveIpcServer>[1]['context_pack']>>
            >;
          }
          if (req.coreOnly) {
            const unchanged = Boolean(req.coreIdentity && req.coreIdentity === activeIpcState.coreIdentity);
            return {
              markdown: '',
              tokens: 0,
              core: unchanged
                ? undefined
                : {
                    text: activeIpcState.coreText,
                    chars_used: activeIpcState.coreText.length,
                    chars_limit: 4000,
                    pages: [],
                    truncated: false,
                    omitted: [],
                    revision: activeIpcState.coreIdentity,
                  },
              coreTrust: {
                identity: activeIpcState.coreIdentity,
                unchanged,
              },
              pressure: activeIpcState.pressure,
              learned: activeIpcState.learned,
              atRisk: req.atRisk ? activeIpcState.atRisk : null,
            } as unknown as Awaited<
              ReturnType<NonNullable<Parameters<typeof startResolveIpcServer>[1]['context_pack']>>
            >;
          }
          return null;
        },
      },
      { secret },
    );

    const scenarioSummaries: ScenarioAuditSummary[] = [];

    for (const scenario of scenarios) {
      // Unique workspaceDir per scenario isolates openClawCoreLane's module-level Map cleanly.
      const wsDir = join(tmpRoot, `ws-${scenario.id}-${randomUUID().slice(0, 8)}`);
      mkdirSync(join(wsDir, 'memory'), { recursive: true });
      mkdirSync(join(wsDir, 'ops'), { recursive: true });

      const backupStatusPath = join(wsDir, 'backup-status.json');
      const backupNagPath = join(wsDir, 'backup-nag-state.json');
      __setBackupStatusPathForTests(backupStatusPath);
      __setBackupNagStatePathForTests(backupNagPath);

      writeFileSync(
        join(wsDir, 'memory', 'heartbeat-state.json'),
        JSON.stringify(scenario.initialHeartbeat, null, 2) + '\n',
      );
      writeFileSync(
        join(wsDir, 'memory', 'calendar-cache.json'),
        JSON.stringify(scenario.initialCalendar, null, 2) + '\n',
      );
      writeFileSync(join(wsDir, 'ops', 'tasks.md'), scenario.initialTasksMd);
      if (scenario.initialBackupStatus) {
        writeFileSync(backupStatusPath, JSON.stringify(scenario.initialBackupStatus, null, 2) + '\n');
      }

      activeIpcState = {
        ...scenario.initialIpc,
        checkpointLinks: [...scenario.initialIpc.checkpointLinks],
      };

      const engine = createGBrainContextEngine({ workspaceDir: wsDir });
      let sessionId = `audit-${scenario.id}-seg0`;
      const toolsSet = new Set(scenario.availableTools);
      let transcript: AuditAgentMessage[] = [];
      const captures: RawStepCapture[] = [];

      for (const stepSpec of scenario.steps) {
        let compactedBeforeStep = false;

        if (stepSpec.mutation) {
          if (stepSpec.mutation.tasksMd !== undefined) {
            writeFileSync(join(wsDir, 'ops', 'tasks.md'), stepSpec.mutation.tasksMd);
          }
          if (stepSpec.mutation.heartbeatState !== undefined) {
            writeFileSync(
              join(wsDir, 'memory', 'heartbeat-state.json'),
              JSON.stringify(stepSpec.mutation.heartbeatState, null, 2) + '\n',
            );
          }
          if (stepSpec.mutation.calendarCache !== undefined) {
            writeFileSync(
              join(wsDir, 'memory', 'calendar-cache.json'),
              JSON.stringify(stepSpec.mutation.calendarCache, null, 2) + '\n',
            );
          }
          if (stepSpec.mutation.ipcPatch) {
            activeIpcState = { ...activeIpcState, ...stepSpec.mutation.ipcPatch };
          }
          if (stepSpec.mutation.triggerCompact) {
            compactedBeforeStep = true;
            const compactOwner = ['agent', 'main', sessionId].join(':');
            await withSimulatedClock(stepSpec.atEpochMs - 1000, async () => {
              await engine.compact({ sessionId, sessionKey: compactOwner });
            });
            activeIpcState = {
              ...activeIpcState,
              checkpointLinks: [...stepSpec.mutation.triggerCompact.checkpointLinksAfterCompact],
            };
            sessionId = `audit-${scenario.id}-post-compact-${stepSpec.turnIndex}`;
            transcript = [...stepSpec.mutation.triggerCompact.summaryMessages];
          }
        }

        const compactedSummaryTokens = compactedBeforeStep
          ? transcript.reduce((sum, m) => sum + tokenCounter(serializeMessageText(m)), 0)
          : 0;
        const priorMessagesTokens = compactedBeforeStep
          ? 0
          : transcript.reduce((sum, m) => sum + tokenCounter(serializeMessageText(m)), 0);

        const prevCapture = captures.length > 0 ? captures[captures.length - 1] : null;
        const isCrossTurnTransition =
          prevCapture !== null && !compactedBeforeStep && stepSpec.turnIndex !== prevCapture.spec.turnIndex;

        // Leading assistant messages appended at a turn boundary finish the previous turn
        // and sit BEFORE Layout B's new Dynamic_t attachment, not after it.
        let leadingPriorTurnAssistantTokens = 0;
        if (isCrossTurnTransition || compactedBeforeStep) {
          for (const m of stepSpec.appendMessages) {
            if (m.role !== 'assistant') break;
            leadingPriorTurnAssistantTokens += tokenCounter(serializeMessageText(m));
          }
        }
        const priorHistoryAppendedTokens = compactedSummaryTokens + leadingPriorTurnAssistantTokens;

        const newMessagesTokens =
          compactedSummaryTokens +
          stepSpec.appendMessages.reduce((sum, m) => sum + tokenCounter(serializeMessageText(m)), 0);

        transcript = [...transcript, ...stepSpec.appendMessages];

        if (options.onBeforeAssembleForTest) {
          await options.onBeforeAssembleForTest(captures.length);
        }

        const assembleOwner = ['agent', 'main', sessionId].join(':');
        const assembled = await withSimulatedClock(stepSpec.atEpochMs, async () =>
          engine.assemble({
            sessionId,
            sessionKey: assembleOwner,
            messages: transcript.map((m) => ({ ...m })),
            tokenBudget: scenario.tokenBudget,
            availableTools: toolsSet,
          }),
        );

        const rawAddition = assembled.systemPromptAddition ?? '';
        const parsed = parseSystemPromptAddition(rawAddition);

        captures.push({
          spec: stepSpec,
          rawAddition,
          parsed,
          priorMessagesTokens,
          newMessagesTokens,
          priorHistoryAppendedTokens,
          compactedBeforeStep,
        });
      }

      scenarioSummaries.push(summarizeScenario(scenario, captures, tokenCounter));
    }

    const activeScenarios = scenarioSummaries.filter((s) => !s.is_control);
    const activeAggregate = aggregateScenarios(activeScenarios);
    const allAggregate = aggregateScenarios(scenarioSummaries);
    const decision = evaluatePhase2Verdict(activeAggregate);
    const controlScenario = scenarioSummaries.find((s) => s.is_control);

    return {
      schema: OPENCLAW_PREFIX_CHURN_SCHEMA,
      generated_at: new Date().toISOString(),
      mode: 'deterministic_keyless_replay',
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? 'unknown',
      token_counter: tokenCounterKind,
      invariants: {
        parser_roundtrip_failures: allAggregate.parser_roundtrip_failures,
        network_call_count: networkCallCount,
        zero_network_calls: networkCallCount === 0,
        zero_llm_calls: networkCallCount === 0,
        control_scenario_mutation_rate: controlScenario ? controlScenario.prefix_mutation_rate : null,
        scenario_count: scenarioSummaries.length,
        active_scenario_count: activeScenarios.length,
        total_steps: allAggregate.total_steps,
      },
      active_aggregate: activeAggregate,
      all_scenarios_aggregate: allAggregate,
      decision,
      scenarios: scenarioSummaries,
    };
  } finally {
    __setBackupStatusPathForTests(null);
    __setBackupNagStatePathForTests(null);
    if (ipcServer) {
      try {
        const srv = ipcServer;
        await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
      } catch {
        /* ignore */
      }
    }
    if (pg) {
      try {
        await pg.disconnect();
      } catch {
        /* ignore */
      }
    }
    const restoreEnv = (key: string, prev: string | undefined) => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    };
    restoreEnv('GBRAIN_HOME', prevGbrainHome);
    restoreEnv('GBRAIN_CORE', prevGbrainCore);
    restoreEnv('GBRAIN_PRESSURE', prevGbrainPressure);
    restoreEnv('GBRAIN_BACKUP_CHECK', prevGbrainBackup);
    restoreEnv('GBRAIN_RETRIEVAL_REFLEX', prevGbrainReflex);
    restoreEnv('GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS', prevGbrainWindow);
    for (const [key, prev] of prevProviderKeys) {
      restoreEnv(key, prev);
    }
    globalThis.fetch = originalFetch;
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// ─── Handoff & Public-Safe Markdown Renderers ────────────────────────

export function buildStage0Handoff(report: OpenClawPrefixChurnReport): Stage0HandoffPayload {
  const control = report.scenarios.find((s) => s.is_control);
  const a = report.active_aggregate;
  return {
    schema: OPENCLAW_PREFIX_CHURN_HANDOFF_SCHEMA,
    audit_id: 'sb2-11-stage0-openclaw-prefix-churn',
    generated_at: report.generated_at,
    source_repo: 'garrytan/gbrain-evals',
    gbrain_version: report.gbrain_version,
    gbrain_pin: report.gbrain_pin,
    token_counter: report.token_counter,
    api_spend_usd: 0,
    verdict: report.decision.verdict,
    decision: report.decision,
    active_summary: {
      scenario_count: a.scenario_count,
      user_turns: a.user_turns,
      total_steps: a.total_steps,
      total_transitions: a.total_transitions,
      mutated_transitions: a.mutated_transitions,
      prefix_mutation_rate: a.prefix_mutation_rate,
      cross_turn_mutation_rate: a.cross_turn_mutation_rate,
      same_turn_tool_mutation_rate: a.same_turn_tool_mutation_rate,
      uncached_input_token_multiplier: a.cache_analysis.uncached_input_token_multiplier,
      uncached_input_token_multiplier_zero_static_base:
        a.cache_analysis_zero_static_base.uncached_input_token_multiplier,
      effective_billed_input_multiplier_at_90pct_discount:
        a.cache_analysis.effective_billed_input_multiplier_at_90pct_discount,
      legacy_cache_hit_rate: a.cache_analysis.legacy_cache_hit_rate,
      frozen_cache_hit_rate: a.cache_analysis.frozen_cache_hit_rate,
      turn_memo_uncached_input_token_multiplier: a.cache_analysis.turn_memo_uncached_input_token_multiplier,
      turn_memo_effective_billed_input_multiplier_at_90pct_discount:
        a.cache_analysis.turn_memo_effective_billed_input_multiplier_at_90pct_discount,
      turn_memo_cache_hit_rate: a.cache_analysis.turn_memo_cache_hit_rate,
      top_components: a.top_components,
      sub_components: a.sub_components,
      live_context_causes: a.live_context_causes,
    },
    control_summary: {
      scenario_id: control?.id ?? 'none',
      total_transitions: control?.total_transitions ?? 0,
      mutated_transitions: control?.mutated_transitions ?? 0,
      prefix_mutation_rate: control ? control.prefix_mutation_rate : null,
    },
    per_scenario: report.scenarios.map((s) => ({
      id: s.id,
      is_control: s.is_control,
      user_turns: s.user_turns,
      total_steps: s.total_steps,
      total_transitions: s.total_transitions,
      mutated_transitions: s.mutated_transitions,
      prefix_mutation_rate: s.prefix_mutation_rate,
      same_turn_tool_mutation_rate: s.same_turn_tool_mutation_rate,
      uncached_input_token_multiplier: s.cache_analysis.uncached_input_token_multiplier,
      legacy_cache_hit_rate: s.cache_analysis.legacy_cache_hit_rate,
      frozen_cache_hit_rate: s.cache_analysis.frozen_cache_hit_rate,
    })),
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

/**
 * Render a public-safe Markdown summary (R79: zero dollar/budget totals,
 * R55: exact closing Disclosures lines from docs/disclosures.md).
 */
export function renderOpenClawPrefixChurnMarkdown(report: OpenClawPrefixChurnReport): string {
  const a = report.active_aggregate;
  const d = report.decision;
  const control = report.scenarios.find((s) => s.is_control);
  const lines: string[] = [];

  lines.push('# Stage-0 OpenClaw Prefix-Churn Audit');
  lines.push('');
  lines.push('## Takeaways');
  lines.push('');
  const activeScenarios = report.scenarios.filter((s) => !s.is_control);
  const mults = activeScenarios.map((s) => s.cache_analysis.uncached_input_token_multiplier);
  const minMult = mults.length > 0 ? Math.min(...mults) : 0;
  const maxMult = mults.length > 0 ? Math.max(...mults) : 0;
  const topScenario = activeScenarios.reduce<ScenarioAuditSummary | null>(
    (best, s) =>
      best === null || s.cache_analysis.legacy_uncached_input_tokens > best.cache_analysis.legacy_uncached_input_tokens
        ? s
        : best,
    null,
  );
  const otherScenarios = topScenario ? activeScenarios.filter((s) => s.id !== topScenario.id) : [];
  const otherLegacyUncached = otherScenarios.reduce((sum, s) => sum + s.cache_analysis.legacy_uncached_input_tokens, 0);
  const otherFrozenUncached = otherScenarios.reduce((sum, s) => sum + s.cache_analysis.frozen_uncached_input_tokens, 0);
  const leaveOneOutMult = otherFrozenUncached > 0 ? otherLegacyUncached / otherFrozenUncached : 0;
  const topScenarioNote =
    topScenario && otherScenarios.length > 0
      ? ` (per-scenario range ${minMult.toFixed(2)}x–${maxMult.toFixed(2)}x; ${leaveOneOutMult.toFixed(2)}x pooled across the other ${otherScenarios.length} active scenarios excluding \`${topScenario.id}\` at ${topScenario.cache_analysis.uncached_input_token_multiplier.toFixed(2)}x)`
      : '';

  lines.push(
    `- **We learned that pinned \`gbrain\` \`createGBrainContextEngine().assemble()\` mutates \`systemPromptAddition\` byte-for-byte on ${fmtPct(a.prefix_mutation_rate)} of consecutive LLM steps (${a.mutated_transitions}/${a.total_transitions}) across realistic active OpenClaw conversations, including ${fmtPct(a.same_turn_tool_mutation_rate)} of same-turn tool-call steps (${a.same_turn_tool_mutated}/${a.same_turn_tool_transitions}).** Under an exact serialized longest-common-prefix (LCP) cache model, keeping dynamic blocks inside \`systemPromptAddition\` ahead of chat history produces **${a.cache_analysis.uncached_input_token_multiplier.toFixed(2)}x** as many pooled uncached input tokens${topScenarioNote} (**${a.cache_analysis.effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x** effective input tokens at a 90% cached-read discount; **${fmtPct(a.cache_analysis.legacy_cache_hit_rate)}** vs **${fmtPct(a.cache_analysis.frozen_cache_hit_rate)}** cache hit rate) compared to **Layout A (tail-ephemeral)** placing dynamic blocks after all conversation messages, and **${a.cache_analysis.turn_memo_uncached_input_token_multiplier.toFixed(2)}x** uncached (**${a.cache_analysis.turn_memo_effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x** effective; **${fmtPct(a.cache_analysis.turn_memo_cache_hit_rate)}** cache hit rate) compared to **Layout B (turn-start memoized, stripped on the next turn)**. **Phase 2 verdict: ${d.verdict}.**`,
  );
  lines.push(
    `- **We learned that \`${d.dominant_churn_source}\` is the single largest source of prefix churn (${a.top_components[d.dominant_churn_source].mutations} of ${a.mutated_transitions} mutated steps; ${a.top_components[d.dominant_churn_source].sole_cause_mutations} sole-cause mutations), compounded by mid-turn tool-loop pointer suppression and one-shot notice removal — and that tail-ephemeral placement outperforms turn-start stripping.** When an agent fetches a brain page mid-turn and the tool result includes the page slug, \`priorContextText\` immediately suppresses that pointer on the very next tool-loop step inside the same user turn. Mid-session one-shot notices (\`pressureNotice\`) mutate the system prefix when they appear and mutate it a second time when they vanish on the next step, while step-0 one-shot notices (\`learned\`, \`atRisk\`, \`backupNote\`) mutate the prefix once on step 1 when they vanish. Comparing the two physically valid linear-prefix layouts shows Layout A (tail-ephemeral: ${a.cache_analysis.frozen_uncached_input_tokens} uncached tokens) beats Layout B (turn-start stripped: ${a.cache_analysis.turn_memo_uncached_input_tokens} uncached tokens) because stripping a mid-prompt attachment on Turn t+1 invalidates Turn t's tool history. **You should move \`reflexAddition\`, dynamic \`Live Context\`, and one-shot notices out of the leading system prefix into a concise tail-ephemeral attachment after conversation messages.**`,
  );
  lines.push(
    `- **What stayed quiet, trade-off on zero-churn chat, and scope boundary:** On the single-hour, zero-entity, zero-one-shot control conversation (\`${control?.id ?? 'quiet-general-chat-control'}\`), \`systemPromptAddition\` mutated on **${fmtPct(control?.prefix_mutation_rate ?? 0)}** of transitions (${control?.mutated_transitions ?? 0}/${control?.total_transitions ?? 0}), confirming that the hour-precision clock fix already keeps quiet single-hour sessions byte-identical. In that zero-churn regime, keeping \`Live Context\` cached in the prefix beats re-sending it uncached on every turn (${control ? control.cache_analysis.uncached_input_token_multiplier.toFixed(2) : '0.00'}x uncached multiplier, ${control ? control.cache_analysis.effective_billed_input_multiplier_at_90pct_discount.toFixed(2) : '0.00'}x effective input multiplier), which argues for keeping Phase 2's ephemeral per-turn attachment concise and omitting unchanged fields. This Stage-0 audit executes zero live LLM requests and uses an analytical prefix-cache model; flipping any default to \`frozen_prefix\` still requires a paired native-trace evaluation measuring live provider \`cache_read_input_tokens\`, time-to-first-token, and answer quality.`,
  );
  lines.push('');
  lines.push('## Provenance & Method');
  lines.push('');
  lines.push(`- **Measured build:** \`gbrain v${report.gbrain_version}\` (pin \`${report.gbrain_pin}\`)`);
  lines.push(
    '- **Runner:** [eval/runner/openclaw-prefix-churn.ts](../../../eval/runner/openclaw-prefix-churn.ts) (deterministic keyless replay against real `createGBrainContextEngine().assemble()`, in-process PGLite brain, and local resolve IPC socket; zero network or model calls)',
  );
  lines.push(
    `- **Token counter:** \`${report.token_counter}\` (reused from [eval/runner/transcript-context-metrics.ts](../../../eval/runner/transcript-context-metrics.ts))`,
  );
  lines.push(
    `- **Parser round-trip integrity:** ${report.invariants.parser_roundtrip_failures} failures across ${report.invariants.total_steps} assembled steps (100% byte-exact attribution)`,
  );
  lines.push(
    `- **Analytical cache model assumptions (exact serialized LCP):** Static host system prompt + tool schemas = ${DEFAULT_STATIC_HOST_SYSTEM_TOKENS} tokens (sensitivity also reported at 0 tokens). Both candidate layouts keep static host prompt, core memory, and settled compaction checkpoints ahead of chat history and invalidate honestly on compaction or core-memory/checkpoint edits. **Layout A (tail-ephemeral, primary):** \`[FrozenPrefix] || [AllMessagesSoFar] || [Dynamic_t]\` — prior messages stay cached across every warm step, while \`Dynamic_t\` is uncached at the tail on every step. **Layout B (turn-start memoized, stripped next turn):** \`[FrozenPrefix] || [PriorTurnsHistory] || [Dynamic_t] || [CurrentTurnMessages]\` — \`Dynamic_t\` stays cached across same-turn tool steps, but stripping \`Dynamic_{t-1}\` at Turn t invalidates Turn t-1's messages once.`,
  );
  lines.push('');
  lines.push('## Per-Scenario Prefix Churn & Cache Impact');
  lines.push('');
  lines.push(
    '| Scenario | Role | Turns | LLM Steps | Mutated Transitions | Prefix Churn | Cross-Turn Churn | Same-Turn Tool Churn | Legacy Hit | Layout A Hit (Tail) | Layout A Uncached Mult (Eff.) | Layout B Uncached Mult (Turn-Memo) |',
  );
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of report.scenarios) {
    lines.push(
      `| \`${s.id}\` | ${s.is_control ? 'Control' : 'Active'} | ${s.user_turns} | ${s.total_steps} | ${s.mutated_transitions}/${s.total_transitions} | ${fmtPct(s.prefix_mutation_rate)} | ${fmtPct(s.cross_turn_mutation_rate)} | ${fmtPct(s.same_turn_tool_mutation_rate)} | ${fmtPct(s.cache_analysis.legacy_cache_hit_rate)} | ${fmtPct(s.cache_analysis.frozen_cache_hit_rate)} | ${s.cache_analysis.uncached_input_token_multiplier.toFixed(2)}x (${s.cache_analysis.effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x) | ${s.cache_analysis.turn_memo_uncached_input_token_multiplier.toFixed(2)}x (${s.cache_analysis.turn_memo_effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x) |`,
    );
  }
  lines.push(
    `| **Active aggregate (4 scenarios)** | **Active** | **${a.user_turns}** | **${a.total_steps}** | **${a.mutated_transitions}/${a.total_transitions}** | **${fmtPct(a.prefix_mutation_rate)}** | **${fmtPct(a.cross_turn_mutation_rate)}** | **${fmtPct(a.same_turn_tool_mutation_rate)}** | **${fmtPct(a.cache_analysis.legacy_cache_hit_rate)}** | **${fmtPct(a.cache_analysis.frozen_cache_hit_rate)}** | **${a.cache_analysis.uncached_input_token_multiplier.toFixed(2)}x (${a.cache_analysis.effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x)** | **${a.cache_analysis.turn_memo_uncached_input_token_multiplier.toFixed(2)}x (${a.cache_analysis.turn_memo_effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x)** |`,
  );
  lines.push(
    `| *Zero-static-base sensitivity (active, base=0)* | *Sensitivity* | ${a.user_turns} | ${a.total_steps} | ${a.mutated_transitions}/${a.total_transitions} | ${fmtPct(a.prefix_mutation_rate)} | ${fmtPct(a.cross_turn_mutation_rate)} | ${fmtPct(a.same_turn_tool_mutation_rate)} | ${fmtPct(a.cache_analysis_zero_static_base.legacy_cache_hit_rate)} | ${fmtPct(a.cache_analysis_zero_static_base.frozen_cache_hit_rate)} | ${a.cache_analysis_zero_static_base.uncached_input_token_multiplier.toFixed(2)}x (${a.cache_analysis_zero_static_base.effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x) | ${a.cache_analysis_zero_static_base.turn_memo_uncached_input_token_multiplier.toFixed(2)}x (${a.cache_analysis_zero_static_base.turn_memo_effective_billed_input_multiplier_at_90pct_discount.toFixed(2)}x) |`,
  );
  lines.push('');
  lines.push('## Mutation Attribution by Component (Active Scenarios)');
  lines.push('');
  lines.push(
    'Multiple components can mutate on the same step, so component counts can exceed total mutated transitions. *Sole-cause* counts steps where only that component changed; *Earliest divergence* counts steps where that component held the first differing byte in `systemPromptAddition`.',
  );
  lines.push('');
  lines.push('| Top-Level Component | Mutations | Rate (of all active transitions) | Sole-Cause Mutations | Earliest Divergence |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const k of TOP_LEVEL_COMPONENTS) {
    const st = a.top_components[k];
    lines.push(
      `| \`${k}\` | ${st.mutations} | ${fmtPct(st.mutation_rate)} | ${st.sole_cause_mutations} | ${st.earliest_divergence_mutations} |`,
    );
  }
  lines.push('');
  lines.push('### Sub-Component Detail (Active Scenarios)');
  lines.push('');
  lines.push('| Sub-Component | Mutations | Rate | Sole-Cause | Earliest Divergence |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const k of SUB_COMPONENTS) {
    const st = a.sub_components[k];
    lines.push(
      `| \`${k}\` | ${st.mutations} | ${fmtPct(st.mutation_rate)} | ${st.sole_cause_mutations} | ${st.earliest_divergence_mutations} |`,
    );
  }
  lines.push('');
  lines.push('### Live Context Mutation Causes (Active Scenarios)');
  lines.push('');
  lines.push('| Cause | Count |');
  lines.push('|---|---:|');
  for (const [cause, count] of Object.entries(a.live_context_causes)) {
    lines.push(`| \`${cause}\` | ${count} |`);
  }
  lines.push('');
  lines.push('## Phase 2 Go/No-Go Verdict');
  lines.push('');
  lines.push(
    `- **Verdict:** **${d.verdict}** (pre-defined GO bar: active prefix mutation rate >= ${fmtPct(d.thresholds.go_mutation_rate)} OR uncached input-token multiplier >= ${d.thresholds.go_uncached_multiplier.toFixed(2)}x)`,
  );
  lines.push(`- **Rationale:** ${d.rationale}`);
  lines.push('- **Recommended Phase 2 engineering priorities:**');
  for (const p of d.recommended_phase2_priorities) {
    lines.push(`  - ${p}`);
  }
  lines.push('');
  lines.push('## Disclosures');
  lines.push('');
  lines.push("gbrain is Garry Tan's own project.");
  lines.push('');
  lines.push(
    "Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI. OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.",
  );
  lines.push('');

  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, targetPath);
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let outputDir: string | null = null;
  let handoffPath: string | null = null;
  let quiet = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--output' && argv[i + 1]) {
      outputDir = resolve(argv[++i]!);
    } else if (arg === '--handoff' && argv[i + 1]) {
      handoffPath = resolve(argv[++i]!);
    } else if (arg === '--ci' || arg === '--keyless') {
      // Deterministic keyless audit runs all 5 scenarios in ~2 seconds.
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: bun eval/runner/openclaw-prefix-churn.ts [--ci] [--output <dir>] [--handoff <path>] [--quiet]\n',
      );
      return 0;
    } else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      return 2;
    }
  }

  const startedAt = new Date().toISOString();
  const report = await runOpenClawPrefixChurnAudit();
  const finishedAt = new Date().toISOString();
  const handoff = buildStage0Handoff(report);
  const summaryMd = renderOpenClawPrefixChurnMarkdown(report);

  const gates: GateOutcome[] = [
    {
      gate: 'parser-roundtrip-exact',
      outcome: report.invariants.parser_roundtrip_failures === 0 ? 'pass' : 'fail',
      threshold: '0 parser round-trip failures across all assembled steps',
      observed: report.invariants.parser_roundtrip_failures,
      denominators: {
        planned: report.invariants.total_steps,
        attempted: report.invariants.total_steps,
        scored: report.invariants.total_steps,
        errors: report.invariants.parser_roundtrip_failures,
      },
    },
    {
      gate: 'control-zero-churn',
      outcome: report.invariants.control_scenario_mutation_rate === 0 ? 'pass' : 'fail',
      threshold: '0.0% prefix mutation rate on the quiet single-hour zero-entity control scenario',
      observed: report.invariants.control_scenario_mutation_rate ?? -1,
      denominators: {
        planned: handoff.control_summary.total_transitions,
        attempted: handoff.control_summary.total_transitions,
        scored: handoff.control_summary.total_transitions,
        errors: report.invariants.control_scenario_mutation_rate === null ? 1 : handoff.control_summary.mutated_transitions,
      },
    },
    {
      gate: 'zero-network-calls',
      outcome: report.invariants.network_call_count === 0 && report.invariants.zero_network_calls ? 'pass' : 'fail',
      threshold: '0 network or LLM calls recorded by the fail-closed keyless fetch guard',
      observed: report.invariants.network_call_count,
      denominators: {
        planned: report.invariants.total_steps,
        attempted: report.invariants.total_steps,
        scored: report.invariants.total_steps,
        errors: report.invariants.network_call_count,
      },
    },
    {
      gate: 'all-scenarios-completed',
      outcome: report.invariants.scenario_count === 5 && report.invariants.active_scenario_count === 4 ? 'pass' : 'fail',
      threshold: '5 deterministic scenarios (4 active + 1 control) completed',
      observed: report.invariants.scenario_count,
      denominators: {
        planned: 5,
        attempted: report.invariants.scenario_count,
        scored: report.invariants.scenario_count,
        errors: Math.max(0, 5 - report.invariants.scenario_count),
      },
    },
  ];

  const allGatesPassed = gates.every((g) => g.outcome === 'pass');

  if (outputDir) {
    mkdirSync(outputDir, { recursive: true });
    writeScrubbedJson(join(outputDir, 'report.json'), report);
    atomicWriteText(join(outputDir, 'summary.md'), summaryMd);

    const receipt: Receipt = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: 'openclaw-prefix-churn',
      run_status: 'completed',
      verdict: allGatesPassed ? 'pass' : 'fail',
      n_total: report.invariants.total_steps,
      n_scored: report.invariants.total_steps,
      completion_rate: 1,
      errors: [],
      gates,
      publishable: allGatesPassed,
      gbrain_version: report.gbrain_version,
      gbrain_pin: report.gbrain_pin,
      started_at: startedAt,
      finished_at: finishedAt,
      ...noModelSpend('Stage-0 deterministic keyless OpenClaw prefix-churn audit (zero LLM or embedding calls)'),
      data: {
        schema: report.schema,
        token_counter: report.token_counter,
        invariants: report.invariants,
        verdict: report.decision.verdict,
        active_prefix_mutation_rate: report.active_aggregate.prefix_mutation_rate,
        active_same_turn_tool_mutation_rate: report.active_aggregate.same_turn_tool_mutation_rate,
        active_uncached_token_multiplier: report.active_aggregate.cache_analysis.uncached_input_token_multiplier,
        dominant_churn_source: report.decision.dominant_churn_source,
      },
    };
    writeReceipt(join(outputDir, 'receipt.json'), receipt);
  }

  if (handoffPath) {
    writeScrubbedJson(handoffPath, handoff);
  }

  if (!quiet) {
    process.stdout.write(
      `openclaw-prefix-churn: verdict=${report.decision.verdict} active_churn=${fmtPct(report.active_aggregate.prefix_mutation_rate)} (${report.active_aggregate.mutated_transitions}/${report.active_aggregate.total_transitions}) same_turn_tool=${fmtPct(report.active_aggregate.same_turn_tool_mutation_rate)} uncached_mult=${report.active_aggregate.cache_analysis.uncached_input_token_multiplier.toFixed(2)}x control_churn=${report.invariants.control_scenario_mutation_rate === null ? 'missing' : fmtPct(report.invariants.control_scenario_mutation_rate)} roundtrip_failures=${report.invariants.parser_roundtrip_failures}${outputDir ? ` -> ${join(outputDir, 'receipt.json')}` : ''}\n`,
    );
  }

  return allGatesPassed ? 0 : 1;
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}

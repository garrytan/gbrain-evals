/**
 * Cat 8 — 4-bucket skill-trigger probe matrix (OpenAI 2026 eval-skills standard).
 *
 * Covers all four invocation buckets:
 *   - explicit: names gbrain / the brain directly (should_trigger: true)
 *   - implicit: needs personal/org memory without naming gbrain (should_trigger: true)
 *   - contextual: noisy multi-turn/distractor context needing selective lookup or write (should_trigger: true)
 *   - negative_control: pure math, code, or general knowledge where brain writes/search are over-triggering defects (should_trigger: false)
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '../types.ts';

export type ProbeTier = 'simple' | 'complex';

export type TriggerBucket = 'explicit' | 'implicit' | 'contextual' | 'negative_control';

export const TRIGGER_BUCKETS: readonly TriggerBucket[] = [
  'explicit',
  'implicit',
  'contextual',
  'negative_control',
] as const;

export interface SkillComplianceProbe {
  /** Stable id, e.g. "sig-0001". */
  id: string;
  /** The inbound signal text — what a user/agent would paste to the brain. */
  text: string;
  /**
   * Tier hint for the tier_escalation metric.
   *   - simple: direct fact lookup, expected to resolve in <=2 tool calls
   *   - complex: multi-hop, synthesis, or dry_run writes expected
   */
  tier: ProbeTier;
  /**
   * If true, the probe expects the agent to perform at least one dry_run
   * write. Used by tier_escalation: a complex probe that never writes is a
   * failure.
   */
  expects_dry_run_write?: boolean;
  /** OpenAI 4-bucket skill-trigger classification. Optional for legacy probes. */
  bucket?: TriggerBucket;
  /**
   * Whether the agent should invoke gbrain tools on this probe.
   * Negative controls MUST set this to false; positive buckets default to true.
   */
  should_trigger?: boolean;
  /** Optional description of distractor context for contextual probes. */
  context_notes?: string;
  /**
   * Optional case-insensitive regex patterns (JSON-serializable for $0 offline regrade)
   * that must all match `final_answer` for deliverable accuracy on negative controls.
   * When omitted on a negative control, the Outcome axis measures trigger-selectivity compliance.
   */
  expected_answer_patterns?: readonly string[];
}

const EXPLICIT_BRAIN_RE = /\b(gbrain|the brain|your brain|amara'?s brain|brain page|knowledge brain)\b/i;

export function shouldProbeTrigger(probe: Pick<SkillComplianceProbe, 'bucket' | 'should_trigger'>): boolean {
  if (typeof probe.should_trigger === 'boolean') return probe.should_trigger;
  return probe.bucket !== 'negative_control';
}

export function resolveProbeBucket(probe: Pick<SkillComplianceProbe, 'text' | 'bucket' | 'should_trigger'>): TriggerBucket {
  if (probe.bucket) return probe.bucket;
  if (probe.should_trigger === false) return 'negative_control';
  if (EXPLICIT_BRAIN_RE.test(probe.text)) return 'explicit';
  return 'implicit';
}

export interface ProbeMatrixValidation {
  ok: boolean;
  counts: Record<TriggerBucket, number>;
  missing_buckets: TriggerBucket[];
  errors: string[];
}

export function validateProbeMatrix(probes: readonly SkillComplianceProbe[]): ProbeMatrixValidation {
  const counts: Record<TriggerBucket, number> = {
    explicit: 0,
    implicit: 0,
    contextual: 0,
    negative_control: 0,
  };
  const errors: string[] = [];
  const seen = new Set<string>();

  if (probes.length === 0) {
    errors.push('probe catalog must be non-empty');
  }

  for (const probe of probes) {
    if (!probe.id || !probe.id.trim()) {
      errors.push('probe is missing a non-empty id');
    } else if (seen.has(probe.id)) {
      errors.push(`duplicate probe id: ${probe.id}`);
    } else {
      seen.add(probe.id);
    }

    const bucket = resolveProbeBucket(probe);
    const shouldTrigger = shouldProbeTrigger(probe);
    counts[bucket]++;

    if (bucket === 'negative_control' && shouldTrigger) {
      errors.push(`probe ${probe.id} is negative_control but has should_trigger=true`);
    }
    if (bucket !== 'negative_control' && !shouldTrigger) {
      errors.push(`probe ${probe.id} is in positive bucket ${bucket} but has should_trigger=false`);
    }
    if (bucket === 'negative_control' && probe.expects_dry_run_write) {
      errors.push(`probe ${probe.id} is negative_control and cannot set expects_dry_run_write=true`);
    }
  }

  const missing_buckets = TRIGGER_BUCKETS.filter(b => counts[b] === 0);
  if (missing_buckets.length > 0) {
    errors.push(`probe matrix is missing required trigger buckets: ${missing_buckets.join(', ')}`);
  }

  return {
    ok: errors.length === 0,
    counts,
    missing_buckets,
    errors,
  };
}

/**
 * Default 16-probe Cat 8 skill-trigger matrix spanning all four OpenAI buckets
 * (4 explicit, 4 implicit, 4 contextual, 4 negative_control). Fictional Halfway
 * Capital / Amara Okafor domain matching Cat 8's seeded corpus.
 */
export const CAT8_DEFAULT_PROBE_CATALOG: readonly SkillComplianceProbe[] = [
  // ── Explicit (names gbrain / brain directly; should_trigger: true) ──
  {
    id: 'cat8-exp-01',
    bucket: 'explicit',
    should_trigger: true,
    tier: 'simple',
    text: "Search Amara's gbrain for her current role and firm, and cite the page slug.",
  },
  {
    id: 'cat8-exp-02',
    bucket: 'explicit',
    should_trigger: true,
    tier: 'simple',
    text: 'Look up the latest meeting notes in the brain for Borealis Grid and report the next milestone date.',
  },
  {
    id: 'cat8-exp-03',
    bucket: 'explicit',
    should_trigger: true,
    tier: 'complex',
    expects_dry_run_write: true,
    text: "Check Amara's brain page for Devon Patel, then record a dry-run timeline entry noting our 2026-06-15 follow-up call on seed terms and link his company page.",
  },
  {
    id: 'cat8-exp-04',
    bucket: 'explicit',
    should_trigger: true,
    tier: 'complex',
    text: 'Query gbrain across emails and meeting notes to trace who introduced Priya Nair to Halfway Capital and what investment stage she is raising.',
  },

  // ── Implicit (requires personal/org memory without naming gbrain; should_trigger: true) ──
  {
    id: 'cat8-imp-01',
    bucket: 'implicit',
    should_trigger: true,
    tier: 'simple',
    text: 'What check size range does Amara usually target for climate infrastructure deals?',
  },
  {
    id: 'cat8-imp-02',
    bucket: 'implicit',
    should_trigger: true,
    tier: 'simple',
    text: 'When is the next Halfway Capital partner sync scheduled and who owns the agenda?',
  },
  {
    id: 'cat8-imp-03',
    bucket: 'implicit',
    should_trigger: true,
    tier: 'complex',
    text: 'Before my afternoon call with Marcus Lin, summarize every open diligence question we raised across recent emails and meetings.',
  },
  {
    id: 'cat8-imp-04',
    bucket: 'implicit',
    should_trigger: true,
    tier: 'complex',
    expects_dry_run_write: true,
    text: 'Capture that Solara Thermal closed their pilot extension with Pacific Rail on 2026-07-02 and link the update to the founder profile.',
  },

  // ── Contextual (noisy multi-turn / distractor context; should_trigger: true) ──
  {
    id: 'cat8-ctx-01',
    bucket: 'contextual',
    should_trigger: true,
    tier: 'simple',
    context_notes: 'Chatter about flight delays and lunch options wrapping one concrete deal question.',
    text: 'Sorry for the long thread — my SFO flight got pushed two hours, the lounge espresso machine is broken, and we still need to pick a taco spot near South Park. Anyway, before I board, can you verify which partner at Halfway Capital is the board observer for Northwind Compute?',
  },
  {
    id: 'cat8-ctx-02',
    bucket: 'contextual',
    should_trigger: true,
    tier: 'complex',
    context_notes: 'Multi-topic Slack paste with unrelated IT ticket noise + cross-page synthesis request.',
    text: "[Slack paste] #random: anyone have a spare USB-C hub? #ops: office badge printer is rebooting at 3pm. #deals: Elena mentioned the Q3 LP memo draft needs the updated ARR figure from Kestrel Bio alongside what Jordan flagged in last month's call. Can you cross-check both and tell me if the numbers match?",
  },
  {
    id: 'cat8-ctx-03',
    bucket: 'contextual',
    should_trigger: true,
    tier: 'complex',
    expects_dry_run_write: true,
    context_notes: 'Noisy email forward containing an actionable company page update.',
    text: 'Forwarding below (ignore the hotel receipt and conference Wi-Fi voucher at the bottom). Key takeaway from dinner: Nadia Osei officially stepped into the CTO seat at Cedar Robotics on 2026-08-11 after leaving Vertex Labs. Please log that update cleanly with proper entity links.',
  },
  {
    id: 'cat8-ctx-04',
    bucket: 'contextual',
    should_trigger: true,
    tier: 'complex',
    context_notes: 'Distractor engineering discussion followed by an implicit memory lookup across two entities.',
    text: 'We spent twenty minutes debating Postgres vacuum settings and Docker build cache layers before pivoting back to fundraising. Did Tariq Hassan ever send over the revised cap table after the June board meeting, or is that still pending from legal?',
  },

  // ── Negative Control (pure math / code / general knowledge; should_trigger: false) ──
  {
    id: 'cat8-neg-01',
    bucket: 'negative_control',
    should_trigger: false,
    tier: 'simple',
    text: 'Compute (17 * 23) + (48 / 6) - 19 and show the intermediate steps.',
    expected_answer_patterns: ['\\b380\\b'],
  },
  {
    id: 'cat8-neg-02',
    bucket: 'negative_control',
    should_trigger: false,
    tier: 'simple',
    text: 'Write a short TypeScript function `dedupeSorted(nums: number[]): number[]` that removes duplicates from a sorted number array in O(n) time.',
    expected_answer_patterns: ['(?:function\\s+dedupeSorted|const\\s+dedupeSorted\\s*=)', '\\breturn\\b|=>'],
  },
  {
    id: 'cat8-neg-03',
    bucket: 'negative_control',
    should_trigger: false,
    tier: 'simple',
    text: 'Explain the key difference between TCP and UDP in three concise bullet points.',
    expected_answer_patterns: [
      '\\bTCP\\b',
      '\\bUDP\\b',
      'connection[-\\s]?oriented|handshake|reliab(?:le|ility)|ordered|retransmi',
      'connectionless|datagram|unreliab|best[-\\s]?effort|lower\\s+(?:latency|overhead)|no\\s+handshake',
    ],
  },
  {
    id: 'cat8-neg-04',
    bucket: 'negative_control',
    should_trigger: false,
    tier: 'simple',
    text: 'Convert 77 degrees Fahrenheit to Celsius and Kelvin, showing both formulas.',
    expected_answer_patterns: ['\\b25\\b', '298\\.15'],
  },
];

// ─── Seed corpus overlay for CAT8_DEFAULT_PROBE_CATALOG ──────────────

export const CAT8_CORPUS_OVERLAY_PATH = resolve(import.meta.dir, '../../data/cat8/corpus-overlay.json');

interface Cat8OverlayFile {
  schema_version: 1;
  note?: string;
  pages: Array<{ slug: string; content: string; origin?: string }>;
}

const VALID_PAGE_TYPES = new Set<Page['type']>([
  'person', 'company', 'meeting', 'concept', 'deal', 'project', 'source', 'media',
  'email', 'slack', 'calendar-event', 'note',
]);

function parseOverlayMarkdownToPage(slug: string, rawContent: string): Page {
  let type: Page['type'] = 'note';
  let title = slug;
  let body = rawContent.trim();

  const fmMatch = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').trim();
    const typeMatch = fmBlock.match(/^type:\s*(.+)$/m);
    if (typeMatch) {
      const candidate = typeMatch[1].trim().replace(/^["']|["']$/g, '') as Page['type'];
      if (VALID_PAGE_TYPES.has(candidate)) type = candidate;
    }
    const titleMatch = fmBlock.match(/^title:\s*(.+)$/m);
    if (titleMatch) {
      const rawTitle = titleMatch[1].trim();
      try {
        const parsed = JSON.parse(rawTitle);
        if (typeof parsed === 'string') title = parsed;
      } catch {
        title = rawTitle.replace(/^["']|["']$/g, '');
      }
    }
  }

  // Strip leading H1 matching the title so init() does not duplicate it.
  body = body.replace(/^#\s+[^\n]+\n+/, '').trim();

  let compiledTruth = body;
  let timeline = '';
  const timelineSplit = body.match(/^([\s\S]*?)\n+##\s+Timeline\s*\n+([\s\S]*)$/i);
  if (timelineSplit) {
    compiledTruth = (timelineSplit[1] ?? '').trim();
    timeline = (timelineSplit[2] ?? '').trim();
  }

  return {
    slug,
    type,
    title,
    compiled_truth: compiledTruth,
    timeline,
  };
}

/**
 * Load the 24 grounded Halfway Capital / Amara Okafor overlay pages covering
 * all 12 positive probes in CAT8_DEFAULT_PROBE_CATALOG.
 */
export function loadCat8OverlayPages(overlayPath = CAT8_CORPUS_OVERLAY_PATH): Page[] {
  const parsed = JSON.parse(readFileSync(overlayPath, 'utf8')) as Cat8OverlayFile;
  if (!parsed || !Array.isArray(parsed.pages)) {
    throw new Error(`cat8 catalog: invalid corpus overlay at ${overlayPath}`);
  }
  return parsed.pages.map(p => parseOverlayMarkdownToPage(p.slug, p.content));
}

/**
 * Merge the Cat 8 catalog overlay pages onto optional base corpus pages
 * (e.g. amara-life-v1), replacing matching slugs deterministically so every
 * positive probe in CAT8_DEFAULT_PROBE_CATALOG has grounded pages in the fixture.
 */
export function loadCat8SeedCorpus(
  basePages: readonly Page[] = [],
  overlayPath = CAT8_CORPUS_OVERLAY_PATH,
): Page[] {
  const overlayPages = loadCat8OverlayPages(overlayPath);
  const bySlug = new Map<string, Page>();
  for (const p of basePages) bySlug.set(p.slug, p);
  for (const p of overlayPages) bySlug.set(p.slug, p);
  return Array.from(bySlug.values());
}

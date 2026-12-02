/**
 * Frozen two-pass deterministic L1 derived-index builder for bitter-lesson-memory (Plan v5 Section 4.3).
 *
 * Question-blind by construction: accepts ONLY raw canonical sessions (never questions or gold labels).
 * Exact per-table token budget split:
 *   - 5% of 240,000 raw tokens = 12,000 tokens:
 *       session_cards <= 7,500 tokens (62.5%, <= 25 tokens/session x 300)
 *       entities      <= 1,500 tokens (12.5%)
 *       claims        <= 3,000 tokens (25.0%)
 *   - 2% = 4,800 tokens, 10% = 24,000 tokens (or scaled linearly to rawTokens when rawTokens != 240K).
 *
 * Pass 1: Non-overlapping 3-session windows with read-only access to the running entities table
 *         (entity_id, canonical_name, aliases) via a frozen temperature-0 JSON extractor.
 * Pass 2: Deterministic cross-window alias union-find merge, chronological claim ordering by
 *         (valid_from, session_id, seq), supersession marking (status = 'superseded',
 *         valid_until = next.valid_from), deterministic recency+salience eviction to fit exact
 *         table token caps, and l1-build-receipt.json emission.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { estimateBlmTokens } from './evidence-meter.ts';
import type { BlmCanonicalSession, BlmQuestion } from './types.ts';

export type L1BudgetPct = 2 | 5 | 10;

export interface L1TableBudgets {
  budget_pct: L1BudgetPct;
  raw_tokens: number;
  total_cap_tokens: number;
  session_cards_cap_tokens: number;
  entities_cap_tokens: number;
  claims_cap_tokens: number;
}

/** Computes exact per-table L1 token budgets (62.5% session_cards, 12.5% entities, 25% claims). */
export function computeL1Budgets(rawTokens: number, budgetPct: L1BudgetPct = 5): L1TableBudgets {
  const total = Math.max(120, Math.round((rawTokens * budgetPct) / 100));
  const cards = Math.floor(total * 0.625);
  const entities = Math.floor(total * 0.125);
  const claims = Math.max(30, total - cards - entities);
  return {
    budget_pct: budgetPct,
    raw_tokens: rawTokens,
    total_cap_tokens: total,
    session_cards_cap_tokens: cards,
    entities_cap_tokens: entities,
    claims_cap_tokens: claims,
  };
}

export interface L1RunningEntity {
  entity_id: string;
  canonical_name: string;
  aliases: string[];
}

export interface L1SessionCardDraft {
  session_id: string;
  date: string;
  channel: string;
  summary: string;
  salience: number;
}

export interface L1EntityDraft {
  entity_id?: string;
  canonical_name: string;
  aliases: string[];
  kind?: string;
  salience: number;
  last_seen: string;
}

export interface L1ClaimDraft {
  entity_ref: string;
  predicate: string;
  value: string;
  valid_from: string;
  session_id: string;
  seq: number;
  salience: number;
}

export interface L1WindowOutput {
  session_cards: L1SessionCardDraft[];
  entities: L1EntityDraft[];
  claims: L1ClaimDraft[];
}

export type L1WindowExtractor = (input: {
  window_index: number;
  sessions: readonly BlmCanonicalSession[];
  running_entities: readonly L1RunningEntity[];
}) => Promise<L1WindowOutput> | L1WindowOutput;

export interface L1FinalSessionCard {
  session_id: string;
  date: string;
  channel: string;
  summary: string;
  salience: number;
  tokens: number;
}

export interface L1FinalEntity {
  entity_id: string;
  canonical_name: string;
  aliases: string[];
  kind: string;
  salience: number;
  last_seen: string;
  tokens: number;
}

export interface L1FinalClaim {
  claim_id: string;
  entity_id: string;
  entity_name: string;
  predicate: string;
  value: string;
  valid_from: string;
  valid_until: string | null;
  status: 'active' | 'superseded';
  session_id: string;
  seq: number;
  salience: number;
  tokens: number;
}

export interface L1BuildReceipt {
  schema_version: 'blm-l1-receipt/v5';
  writer_model: string;
  budget_pct: L1BudgetPct;
  budgets: L1TableBudgets;
  realized: {
    session_cards_tokens: number;
    entities_tokens: number;
    claims_tokens: number;
    total_tokens: number;
    realized_rate_pct: number;
    db_bytes: number;
    windows_processed: number;
    sessions_ingested: number;
    session_cards_kept: number;
    entities_kept: number;
    claims_kept: number;
    claims_superseded: number;
  };
  l1_sha256: string;
  /** Strictly post-hoc diagnostic (never consulted during build). */
  post_hoc_gold_survival?: {
    evaluated_questions: number;
    gold_sessions_in_cards: number;
    gold_answers_in_claims: number;
    gold_answer_survival_rate: number;
  };
}

function slugifyEntity(name: string): string {
  return name.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'entity';
}

function normKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function capWords(text: string, maxTokens: number): string {
  if (estimateBlmTokens(text) <= maxTokens) return text;
  const words = text.split(/\s+/);
  const kept: string[] = [];
  for (const w of words) {
    const candidate = kept.length ? `${kept.join(' ')} ${w}` : w;
    if (kept.length > 0 && estimateBlmTokens(candidate) > maxTokens) break;
    kept.push(w);
  }
  return kept.join(' ');
}

/**
 * Deterministic, question-blind scripted L1 extractor for keyless CI & unit tests.
 * Reads ONLY turn text patterns (never questions or gold labels) to extract concise
 * session cards, cross-channel alias links, and structured dated claims.
 */
export const scriptedL1Extractor: L1WindowExtractor = ({ sessions }) => {
  const session_cards: L1SessionCardDraft[] = [];
  const entities: L1EntityDraft[] = [];
  const claims: L1ClaimDraft[] = [];

  for (const s of sessions) {
    // Build compact <= 25-token session summary from channel, date, title, and first clause.
    const lead = s.turns[0]?.text.split('.')[0] ?? s.title;
    const summary = capWords(`${s.date} ${s.channel}: ${lead}`, 22);
    session_cards.push({
      session_id: s.session_id,
      date: s.date,
      channel: s.channel,
      summary,
      salience: 1.0,
    });

    for (const t of s.turns) {
      const txt = t.text;
      // Alias hop 1: "<Entity> now routes vendor mail through <email> and responds on chat as <@handle>"
      const hop1 = /Account onboarding record:\s*([A-Z][A-Za-z0-9 ]+?)\s+now routes vendor mail through\s+(\S+)\s+and responds on chat as\s+(@[A-Za-z0-9_]+)/.exec(txt);
      if (hop1) {
        entities.push({
          canonical_name: hop1[1]!.trim(),
          aliases: [hop1[2]!.replace(/[.,;]$/, ''), hop1[3]!.replace(/[.,;]$/, '')],
          kind: 'org',
          salience: 5.0,
          last_seen: t.ts,
        });
      }
      // Alias hop 2: "referring to <@handle> internally as <Project X>"
      const hop2 = /referring to\s+(@[A-Za-z0-9_]+)\s+internally as\s+(Project [A-Z][A-Za-z]+)/.exec(txt);
      if (hop2) {
        entities.push({
          canonical_name: hop2[1]!.trim(),
          aliases: [hop2[2]!.trim()],
          kind: 'org',
          salience: 5.0,
          last_seen: t.ts,
        });
      }
      // S3 claim on codename: "ops leadership that <Project X> operates under <attr> <val>."
      const s3m = /ops leadership that\s+(Project [A-Z][A-Za-z]+)\s+operates under\s+([a-z0-9 -]+?)\s+([A-Z][A-Za-z0-9-]+)\./.exec(txt);
      if (s3m) {
        claims.push({
          entity_ref: s3m[1]!.trim(),
          predicate: s3m[2]!.trim(),
          value: s3m[3]!.trim(),
          valid_from: t.ts,
          session_id: s.session_id,
          seq: t.seq,
          salience: 5.0,
        });
      }
      // S4 bank early + late supersession
      const bankEarly = /settlement bank for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+is\s+([A-Z][A-Za-z ]+?)\s+for all wire/.exec(txt);
      if (bankEarly) {
        entities.push({ canonical_name: bankEarly[1]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: bankEarly[1]!.trim(), predicate: 'settlement bank', value: bankEarly[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const bankLate = /moved\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+outgoing wire disbursements exclusively onto\s+([A-Z][A-Za-z ]+?)\s+starting/.exec(txt);
      if (bankLate) {
        entities.push({ canonical_name: bankLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: bankLate[1]!.trim(), predicate: 'settlement bank', value: bankLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      // S4 datacenter early + late supersession
      const dcEarly = /backup datacenter city for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+as\s+([A-Z][A-Za-z ]+?)\s+in the failover/.exec(txt);
      if (dcEarly) {
        entities.push({ canonical_name: dcEarly[1]!.trim(), aliases: [], kind: 'org', salience: 4.5, last_seen: t.ts });
        claims.push({ entity_ref: dcEarly[1]!.trim(), predicate: 'backup datacenter city', value: dcEarly[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.5 });
      }
      const dcLate = /cut over\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+cold-standby replication racks to\s+([A-Z][A-Za-z ]+?)\s+over the weekend/.exec(txt);
      if (dcLate) {
        entities.push({ canonical_name: dcLate[1]!.trim(), aliases: [], kind: 'org', salience: 5.0, last_seen: t.ts });
        claims.push({ entity_ref: dcLate[1]!.trim(), predicate: 'backup datacenter city', value: dcLate[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 5.0 });
      }
      // S4 unchanged freight cap + escalation lead
      const capM = /quarterly freight cap for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+at\s+(\d+)\s+pallets/.exec(txt);
      if (capM) {
        entities.push({ canonical_name: capM[1]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: capM[1]!.trim(), predicate: 'quarterly freight cap', value: capM[2]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
      const escM = /lists\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+as the escalation lead for\s+([A-Z][A-Za-z]+ [A-Z][A-Za-z]+)\s+incidents/.exec(txt);
      if (escM) {
        entities.push({ canonical_name: escM[2]!.trim(), aliases: [], kind: 'org', salience: 4.0, last_seen: t.ts });
        claims.push({ entity_ref: escM[2]!.trim(), predicate: 'escalation lead', value: escM[1]!.trim(), valid_from: t.ts, session_id: s.session_id, seq: t.seq, salience: 4.0 });
      }
    }
  }

  return { session_cards, entities, claims };
};

export interface BuildL1Options {
  dbPath: string;
  receiptPath?: string;
  sessions: readonly BlmCanonicalSession[];
  budgetPct?: L1BudgetPct;
  /** Override raw token denominator (for example full world tokens when building early-only S7 snapshot). */
  rawTokensOverride?: number;
  writerModel?: string;
  extractor?: L1WindowExtractor;
  /** Optional post-hoc ONLY gold diagnostic (computed strictly AFTER l1.db is written). */
  postHocQuestions?: readonly BlmQuestion[];
}

/**
 * Runs the frozen two-pass deterministic L1 build and persists l1.db + l1-build-receipt.json.
 */
export async function buildL1Database(opts: BuildL1Options): Promise<{
  dbPath: string;
  receipt: L1BuildReceipt;
  entities: L1FinalEntity[];
  claims: L1FinalClaim[];
  sessionCards: L1FinalSessionCard[];
}> {
  const budgetPct: L1BudgetPct = opts.budgetPct ?? 5;
  const writerModel = opts.writerModel ?? 'scripted:deterministic-l1';
  const extractor = opts.extractor ?? scriptedL1Extractor;

  const rawTokens = opts.rawTokensOverride ?? opts.sessions.reduce(
    (sum, s) => sum + s.turns.reduce((acc, t) => acc + estimateBlmTokens(t.text), 0),
    0,
  );
  const budgets = computeL1Budgets(rawTokens, budgetPct);

  // ── Pass 1: Non-overlapping 3-session windows with read-only running entity view ──
  const draftCards: L1SessionCardDraft[] = [];
  const draftEntities: L1EntityDraft[] = [];
  const draftClaims: L1ClaimDraft[] = [];
  const runningByKey = new Map<string, L1RunningEntity>();
  let windowsProcessed = 0;

  for (let i = 0; i < opts.sessions.length; i += 3) {
    const windowSessions = opts.sessions.slice(i, i + 3);
    const snapshot: L1RunningEntity[] = [...new Set(runningByKey.values())].map(e => ({
      entity_id: e.entity_id,
      canonical_name: e.canonical_name,
      aliases: [...e.aliases],
    }));
    const out = await extractor({
      window_index: windowsProcessed,
      sessions: windowSessions,
      running_entities: snapshot,
    });
    windowsProcessed++;
    draftCards.push(...out.session_cards);
    draftEntities.push(...out.entities);
    draftClaims.push(...out.claims);

    // Update running entity table for subsequent windows.
    for (const e of out.entities) {
      const names = [e.canonical_name, ...e.aliases].map(normKey).filter(Boolean);
      let target: L1RunningEntity | undefined;
      for (const n of names) {
        target = runningByKey.get(n);
        if (target) break;
      }
      if (!target) {
        target = {
          entity_id: e.entity_id ?? slugifyEntity(e.canonical_name),
          canonical_name: e.canonical_name,
          aliases: [...new Set(e.aliases.filter(a => normKey(a) !== normKey(e.canonical_name)))],
        };
      } else {
        // Prefer non-@ non-email canonical name if current canonical was a handle.
        if (target.canonical_name.startsWith('@') && !e.canonical_name.startsWith('@')) {
          target.aliases = [...new Set([target.canonical_name, ...target.aliases])];
          target.canonical_name = e.canonical_name;
          target.entity_id = e.entity_id ?? slugifyEntity(e.canonical_name);
        }
        const mergedAliases = new Set([...target.aliases, e.canonical_name, ...e.aliases]);
        mergedAliases.delete(target.canonical_name);
        target.aliases = [...mergedAliases].sort();
      }
      for (const n of [target.canonical_name, ...target.aliases].map(normKey)) {
        runningByKey.set(n, target);
      }
    }
  }

  // ── Pass 2: Deterministic alias union-find merge, chronological supersession, and budget caps ──
  // Union-find across all draft entities so multi-hop alias merges across windows unify cleanly.
  interface MergedEntityAcc {
    entity_id: string;
    canonical_name: string;
    aliases: Set<string>;
    kind: string;
    salience: number;
    last_seen: string;
  }
  const mergedList: MergedEntityAcc[] = [];
  const nameToAcc = new Map<string, MergedEntityAcc>();

  const registerEntityAcc = (draft: L1EntityDraft): MergedEntityAcc => {
    const allNames = [draft.canonical_name, ...draft.aliases].filter(Boolean);
    const matching = new Set<MergedEntityAcc>();
    for (const n of allNames) {
      const hit = nameToAcc.get(normKey(n));
      if (hit) matching.add(hit);
    }
    let primary: MergedEntityAcc;
    if (matching.size === 0) {
      primary = {
        entity_id: draft.entity_id ?? slugifyEntity(draft.canonical_name),
        canonical_name: draft.canonical_name,
        aliases: new Set(draft.aliases.filter(a => normKey(a) !== normKey(draft.canonical_name))),
        kind: draft.kind ?? 'org',
        salience: draft.salience,
        last_seen: draft.last_seen,
      };
      mergedList.push(primary);
    } else {
      const candidates = [...matching];
      // Deterministic representative: prefer proper canonical name (not @handle, not email, not Project), then earliest entity_id.
      const rankName = (s: string) => (s.startsWith('@') || s.includes('@') ? 2 : s.startsWith('Project ') ? 1 : 0);
      candidates.sort((a, b) => rankName(a.canonical_name) - rankName(b.canonical_name) || (a.entity_id < b.entity_id ? -1 : 1));
      primary = candidates[0]!;
      if (rankName(draft.canonical_name) < rankName(primary.canonical_name)) {
        primary.aliases.add(primary.canonical_name);
        primary.canonical_name = draft.canonical_name;
        primary.entity_id = draft.entity_id ?? slugifyEntity(draft.canonical_name);
      } else if (normKey(draft.canonical_name) !== normKey(primary.canonical_name)) {
        primary.aliases.add(draft.canonical_name);
      }
      for (const a of draft.aliases) {
        if (normKey(a) !== normKey(primary.canonical_name)) primary.aliases.add(a);
      }
      primary.salience = Math.max(primary.salience, draft.salience);
      if (draft.last_seen > primary.last_seen) primary.last_seen = draft.last_seen;

      // Merge any secondary clusters into primary.
      for (let k = 1; k < candidates.length; k++) {
        const sec = candidates[k]!;
        if (normKey(sec.canonical_name) !== normKey(primary.canonical_name)) primary.aliases.add(sec.canonical_name);
        for (const a of sec.aliases) {
          if (normKey(a) !== normKey(primary.canonical_name)) primary.aliases.add(a);
        }
        primary.salience = Math.max(primary.salience, sec.salience);
        if (sec.last_seen > primary.last_seen) primary.last_seen = sec.last_seen;
        const idx = mergedList.indexOf(sec);
        if (idx >= 0) mergedList.splice(idx, 1);
      }
    }
    primary.aliases.delete(primary.canonical_name);
    for (const n of [primary.canonical_name, ...primary.aliases]) {
      nameToAcc.set(normKey(n), primary);
    }
    return primary;
  };

  for (const d of draftEntities) registerEntityAcc(d);

  // Resolve claims onto merged entities, sort by (valid_from, session_id, seq), and compute supersession.
  interface ClaimSortable {
    entity_id: string;
    entity_name: string;
    predicate: string;
    value: string;
    valid_from: string;
    session_id: string;
    seq: number;
    salience: number;
  }
  const resolvedClaims: ClaimSortable[] = draftClaims.map(c => {
    let acc = nameToAcc.get(normKey(c.entity_ref));
    if (!acc) {
      acc = registerEntityAcc({
        canonical_name: c.entity_ref,
        aliases: [],
        kind: 'org',
        salience: c.salience,
        last_seen: c.valid_from,
      });
    }
    return {
      entity_id: acc.entity_id,
      entity_name: acc.canonical_name,
      predicate: c.predicate.trim().toLowerCase(),
      value: c.value.trim(),
      valid_from: c.valid_from,
      session_id: c.session_id,
      seq: c.seq,
      salience: c.salience,
    };
  });

  resolvedClaims.sort((a, b) =>
    (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0)
    || (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0)
    || (a.seq - b.seq),
  );

  // Group by (entity_id, predicate) and mark superseded claims deterministically.
  const claimGroups = new Map<string, ClaimSortable[]>();
  for (const c of resolvedClaims) {
    const key = `${c.entity_id}\u0000${c.predicate}`;
    const list = claimGroups.get(key) ?? [];
    list.push(c);
    claimGroups.set(key, list);
  }

  const allFinalClaims: L1FinalClaim[] = [];
  let claimSeq = 0;
  for (const list of claimGroups.values()) {
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]!;
      const next = list[i + 1];
      const superseded = next !== undefined && normKey(next.value) !== normKey(cur.value);
      claimSeq++;
      const claimId = `clm-${String(claimSeq).padStart(4, '0')}`;
      const tokens = estimateBlmTokens(`${cur.entity_name} ${cur.predicate} ${cur.value} ${cur.valid_from} ${cur.session_id}`);
      allFinalClaims.push({
        claim_id: claimId,
        entity_id: cur.entity_id,
        entity_name: cur.entity_name,
        predicate: cur.predicate,
        value: cur.value,
        valid_from: cur.valid_from,
        valid_until: superseded ? next!.valid_from : null,
        status: superseded ? 'superseded' : 'active',
        session_id: cur.session_id,
        seq: cur.seq,
        salience: cur.salience,
        tokens,
      });
    }
  }

  // Deterministic recency + salience eviction to enforce exact per-table token caps.
  // 1) session_cards
  const maxTokensPerCard = Math.max(8, Math.floor(budgets.session_cards_cap_tokens / Math.max(1, draftCards.length)));
  const scoredCards: L1FinalSessionCard[] = draftCards
    .map(c => {
      const trimmedSummary = capWords(c.summary, Math.min(25, maxTokensPerCard));
      const tokens = estimateBlmTokens(`${c.session_id} ${c.date} ${c.channel} ${trimmedSummary}`);
      return { ...c, summary: trimmedSummary, tokens };
    })
    .sort((a, b) => b.salience - a.salience || (b.date < a.date ? -1 : b.date > a.date ? 1 : 0) || (a.session_id < b.session_id ? -1 : 1));
  const keptCards: L1FinalSessionCard[] = [];
  let cardsUsed = 0;
  for (const c of scoredCards) {
    if (cardsUsed + c.tokens > budgets.session_cards_cap_tokens) continue;
    keptCards.push(c);
    cardsUsed += c.tokens;
  }
  keptCards.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.session_id < b.session_id ? -1 : 1));

  // 2) entities
  const scoredEntities: L1FinalEntity[] = mergedList
    .map(e => {
      const aliases = [...e.aliases].sort();
      const tokens = estimateBlmTokens(`${e.entity_id} ${e.canonical_name} ${aliases.join(' ')}`);
      return { entity_id: e.entity_id, canonical_name: e.canonical_name, aliases, kind: e.kind, salience: e.salience, last_seen: e.last_seen, tokens };
    })
    .sort((a, b) => b.salience - a.salience || (b.last_seen < a.last_seen ? -1 : b.last_seen > a.last_seen ? 1 : 0) || (a.entity_id < b.entity_id ? -1 : 1));
  const keptEntities: L1FinalEntity[] = [];
  let entitiesUsed = 0;
  for (const e of scoredEntities) {
    if (entitiesUsed + e.tokens > budgets.entities_cap_tokens) continue;
    keptEntities.push(e);
    entitiesUsed += e.tokens;
  }

  // 3) claims (prioritize active + high salience + recent valid_from, keeping superseded history when budget allows)
  const scoredClaims = [...allFinalClaims].sort(
    (a, b) =>
      (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
      || b.salience - a.salience
      || (b.valid_from < a.valid_from ? -1 : b.valid_from > a.valid_from ? 1 : 0)
      || (a.claim_id < b.claim_id ? -1 : 1),
  );
  const keptClaims: L1FinalClaim[] = [];
  let claimsUsed = 0;
  for (const c of scoredClaims) {
    if (claimsUsed + c.tokens > budgets.claims_cap_tokens) continue;
    keptClaims.push(c);
    claimsUsed += c.tokens;
  }
  keptClaims.sort((a, b) => (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0) || (a.claim_id < b.claim_id ? -1 : 1));

  // Persist physically isolated l1.db (ZERO raw turns table!).
  mkdirSync(dirname(opts.dbPath), { recursive: true });
  if (existsSync(opts.dbPath)) rmSync(opts.dbPath, { force: true });
  const db = new Database(opts.dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE session_cards (
        session_id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        channel TEXT NOT NULL,
        summary TEXT NOT NULL,
        salience REAL NOT NULL
      );
      CREATE TABLE entities (
        entity_id TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        salience REAL NOT NULL,
        last_seen TEXT NOT NULL
      );
      CREATE TABLE entity_aliases (
        alias TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        PRIMARY KEY (alias, entity_id)
      );
      CREATE TABLE claims (
        claim_id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        entity_name TEXT NOT NULL,
        predicate TEXT NOT NULL,
        value TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        status TEXT NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        salience REAL NOT NULL
      );
      CREATE VIRTUAL TABLE l1_cards_fts USING fts5(summary, session_id UNINDEXED, date UNINDEXED, channel UNINDEXED, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE l1_claims_fts USING fts5(entity_name, predicate, value, claim_id UNINDEXED, entity_id UNINDEXED, status UNINDEXED, valid_from UNINDEXED, session_id UNINDEXED, seq UNINDEXED, tokenize = 'porter unicode61');
    `);
    const insCard = db.prepare('INSERT INTO session_cards (session_id, date, channel, summary, salience) VALUES (?, ?, ?, ?, ?)');
    const insCardFts = db.prepare('INSERT INTO l1_cards_fts (summary, session_id, date, channel) VALUES (?, ?, ?, ?)');
    const insEnt = db.prepare('INSERT INTO entities (entity_id, canonical_name, aliases_json, kind, salience, last_seen) VALUES (?, ?, ?, ?, ?, ?)');
    const insAlias = db.prepare('INSERT OR IGNORE INTO entity_aliases (alias, entity_id) VALUES (?, ?)');
    const insClaim = db.prepare('INSERT INTO claims (claim_id, entity_id, entity_name, predicate, value, valid_from, valid_until, status, session_id, seq, salience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insClaimFts = db.prepare('INSERT INTO l1_claims_fts (entity_name, predicate, value, claim_id, entity_id, status, valid_from, session_id, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');

    db.transaction(() => {
      for (const c of keptCards) {
        insCard.run(c.session_id, c.date, c.channel, c.summary, c.salience);
        insCardFts.run(c.summary, c.session_id, c.date, c.channel);
      }
      for (const e of keptEntities) {
        insEnt.run(e.entity_id, e.canonical_name, JSON.stringify(e.aliases), e.kind, e.salience, e.last_seen);
        insAlias.run(e.canonical_name.toLowerCase(), e.entity_id);
        for (const a of e.aliases) insAlias.run(a.toLowerCase(), e.entity_id);
      }
      for (const cl of keptClaims) {
        insClaim.run(cl.claim_id, cl.entity_id, cl.entity_name, cl.predicate, cl.value, cl.valid_from, cl.valid_until, cl.status, cl.session_id, cl.seq, cl.salience);
        insClaimFts.run(cl.entity_name, cl.predicate, cl.value, cl.claim_id, cl.entity_id, cl.status, cl.valid_from, cl.session_id, cl.seq);
      }
    })();
  } finally {
    db.close();
  }

  const dbBytes = statSync(opts.dbPath).size;
  const totalUsed = cardsUsed + entitiesUsed + claimsUsed;
  const l1Sha = createHash('sha256')
    .update(JSON.stringify({ keptCards, keptEntities, keptClaims }))
    .digest('hex');

  // Optional strictly post-hoc diagnostic (never affects build).
  let postHoc: L1BuildReceipt['post_hoc_gold_survival'];
  if (opts.postHocQuestions?.length) {
    const cardSet = new Set(keptCards.map(c => c.session_id));
    const claimValsLower = keptClaims.filter(c => c.status === 'active').map(c => c.value.toLowerCase());
    let goldInCards = 0;
    let goldInClaims = 0;
    const positive = opts.postHocQuestions.filter(q => q.canonical_answer !== null);
    for (const q of positive) {
      if (q.gold_sessions.some(sid => cardSet.has(sid))) goldInCards++;
      const needle = String(q.canonical_answer).toLowerCase();
      if (claimValsLower.some(v => v.includes(needle) || needle.includes(v))) goldInClaims++;
    }
    postHoc = {
      evaluated_questions: positive.length,
      gold_sessions_in_cards: goldInCards,
      gold_answers_in_claims: goldInClaims,
      gold_answer_survival_rate: positive.length ? goldInClaims / positive.length : 0,
    };
  }

  const receipt: L1BuildReceipt = {
    schema_version: 'blm-l1-receipt/v5',
    writer_model: writerModel,
    budget_pct: budgetPct,
    budgets,
    realized: {
      session_cards_tokens: cardsUsed,
      entities_tokens: entitiesUsed,
      claims_tokens: claimsUsed,
      total_tokens: totalUsed,
      realized_rate_pct: rawTokens > 0 ? Number(((totalUsed / rawTokens) * 100).toFixed(3)) : 0,
      db_bytes: dbBytes,
      windows_processed: windowsProcessed,
      sessions_ingested: opts.sessions.length,
      session_cards_kept: keptCards.length,
      entities_kept: keptEntities.length,
      claims_kept: keptClaims.length,
      claims_superseded: keptClaims.filter(c => c.status === 'superseded').length,
    },
    l1_sha256: l1Sha,
    ...(postHoc ? { post_hoc_gold_survival: postHoc } : {}),
  };

  if (opts.receiptPath) {
    mkdirSync(dirname(opts.receiptPath), { recursive: true });
    writeFileSync(opts.receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  }

  return { dbPath: opts.dbPath, receipt, entities: keptEntities, claims: keptClaims, sessionCards: keptCards };
}

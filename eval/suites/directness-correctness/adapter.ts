/**
 * Keyless execution adapters for the Directness & Correctness benchmark (GST-6987):
 *   1. Synthetic in-memory deterministic adapter (--mode synthetic)
 *   2. External pre-recorded candidate answers adapter (--answers <json|jsonl>)
 *   3. Real local gbrain release-check adapter (--mode release-check --gbrain-bin <path>)
 *      supporting fresh-install, upgrade, and read-only existing-brain paths under
 *      strict hermetic keylessEnv isolation ($0.00 live API spend, zero network calls).
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { brainDirs, jsonOut, keylessEnv, type BrainDirs } from '../../runner/nightly/smokes/harness.ts';
import { parseGbrainSearchPayload } from '../gbreal-scale/gbrain-client.ts';
import type { GbrainRawHit } from '../gbreal-scale/types.ts';
import { redactUrlPasswords } from '../../runner/hermetic-env.ts';
import type {
  BenchmarkQuestion,
  CandidateAnswer,
  CorpusDocument,
  DirectnessCorrectnessPack,
} from './types.ts';

export interface ResolvedGbrainCommand {
  cmd: string;
  prefixArgs: string[];
  display: string;
}

/**
 * Resolve --gbrain-bin whether the caller passes a checkout/overlay directory
 * (containing src/cli.ts), a .ts/.js entry script, or an installed gbrain binary.
 */
export function resolveGbrainCommand(gbrainBin: string): ResolvedGbrainCommand {
  const trimmed = gbrainBin.trim();
  if (!trimmed) throw new Error('--gbrain-bin must be a non-empty path or executable name');
  const abs = resolve(trimmed);
  if (existsSync(abs)) {
    const st = statSync(abs);
    if (st.isDirectory()) {
      const cli = join(abs, 'src/cli.ts');
      if (!existsSync(cli)) {
        throw new Error(`--gbrain-bin directory "${abs}" does not contain src/cli.ts`);
      }
      return { cmd: 'bun', prefixArgs: ['--no-env-file', cli], display: `bun ${cli}` };
    }
    if (abs.endsWith('.ts') || abs.endsWith('.js') || abs.endsWith('.mjs')) {
      return { cmd: 'bun', prefixArgs: ['--no-env-file', abs], display: `bun ${abs}` };
    }
    return { cmd: abs, prefixArgs: [], display: abs };
  }
  return { cmd: trimmed, prefixArgs: [], display: trimmed };
}

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

function runResolvedGbrain(
  bin: ResolvedGbrainCommand,
  args: string[],
  opts: { env: Record<string, string>; cwd: string; timeoutMs?: number },
): Promise<CliRunResult> {
  const t0 = performance.now();
  return new Promise(res => {
    const proc = spawn(bin.cmd, [...bin.prefixArgs, ...args], { env: opts.env, cwd: opts.cwd });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const finishTimeout = () => {
      if (!settled) {
        settled = true;
        res({
          code: 124,
          stdout: redactUrlPasswords(stdout),
          stderr: redactUrlPasswords(`${stderr}\n[timeout after ${timeoutMs}ms]`),
          ms: Number((performance.now() - t0).toFixed(2)),
        });
      }
    };
    let reapTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        reapTimer = setTimeout(finishTimeout, 1_000);
        proc.once('close', () => {
          if (reapTimer) clearTimeout(reapTimer);
          finishTimeout();
        });
      }
    }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => { if (stdout.length < 4_000_000) stdout += c; });
    proc.stderr.on('data', (c: string) => { if (stderr.length < 4_000_000) stderr += c; });
    proc.stdin.end();
    proc.on('close', code => {
      if (!settled && !timedOut) {
        settled = true;
        clearTimeout(timer);
        if (reapTimer) clearTimeout(reapTimer);
        res({
          code: code ?? 1,
          stdout: redactUrlPasswords(stdout),
          stderr: redactUrlPasswords(stderr),
          ms: Number((performance.now() - t0).toFixed(2)),
        });
      }
    });
    proc.on('error', err => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (reapTimer) clearTimeout(reapTimer);
        res({
          code: 1,
          stdout: redactUrlPasswords(stdout),
          stderr: redactUrlPasswords(`${stderr}\n${err.message}`),
          ms: Number((performance.now() - t0).toFixed(2)),
        });
      }
    });
  });
}

function yamlEscape(s: string): string {
  return JSON.stringify(s);
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export type DirectnessGbrainHit = GbrainRawHit & {
  effectiveDate?: string | null;
};

const HIT_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})/;

function extractHitDates(rawText: string): Map<string, string> {
  const dates = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const firstLine = rawText.split('\n').find(l => l.trim().startsWith('[') || l.trim().startsWith('{'));
    if (!firstLine) return dates;
    try { parsed = JSON.parse(firstLine); } catch { return dates; }
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (
          Array.isArray((parsed as Record<string, unknown>).results)
            ? (parsed as Record<string, unknown>).results as unknown[]
            : Array.isArray((parsed as Record<string, unknown>).rows)
              ? (parsed as Record<string, unknown>).rows as unknown[]
              : Array.isArray((parsed as Record<string, unknown>).hits)
                ? (parsed as Record<string, unknown>).hits as unknown[]
                : []
        )
      : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const slug = String(r.slug ?? r.page_slug ?? '').trim().toLowerCase();
    if (!slug || dates.has(slug)) continue;
    const rawDate = typeof r.effective_date === 'string'
      ? r.effective_date
      : typeof r.date === 'string'
        ? r.date
        : typeof r.event_date === 'string'
          ? r.event_date
          : null;
    if (rawDate) {
      const m = HIT_DATE_PREFIX_RE.exec(rawDate.trim());
      if (m) dates.set(slug, m[1]!);
    }
  }
  return dates;
}

/**
 * Export CorpusDocuments to clean Markdown files whose relative paths match
 * their frontmatter slugs (e.g. calendar/nr01-sync-a.md -> slug: calendar/nr01-sync-a).
 */
const SAFE_SLUG_RE = /^[a-z][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;

export function exportCorpusToDir(docs: readonly CorpusDocument[], outDir: string): number {
  const resolvedRoot = resolve(outDir);
  mkdirSync(resolvedRoot, { recursive: true });
  let written = 0;
  for (const doc of docs) {
    if (!SAFE_SLUG_RE.test(doc.slug)) {
      throw new Error(`Refusing to export unsafe corpus slug outside allowed pattern: ${JSON.stringify(doc.slug)}`);
    }
    const filePath = resolve(resolvedRoot, `${doc.slug}.md`);
    const rel = relative(resolvedRoot, filePath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing path traversal outside export root for slug ${JSON.stringify(doc.slug)}`);
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const fmLines = [
      '---',
      `type: ${yamlEscape(doc.type)}`,
      `title: ${yamlEscape(doc.title)}`,
      `slug: ${doc.slug}`,
      `source: ${doc.source}`,
      `date: ${doc.date}`,
    ];
    if (doc.updated_at) fmLines.push(`updated_at: ${doc.updated_at}`);
    if (doc.status) fmLines.push(`status: ${doc.status}`);
    if (doc.supersedes) fmLines.push(`supersedes: ["[[${doc.supersedes}]]"]`);
    if (doc.superseded_by) fmLines.push(`superseded_by: ${doc.superseded_by}`);
    fmLines.push('---', '');

    const sections = [`# ${doc.title.replace(/\r?\n/g, ' ')}`, '', doc.body.trim()];
    if (doc.facts && doc.facts.length > 0) {
      sections.push('', '<!--- gbrain:facts:begin -->');
      for (const f of doc.facts) sections.push(`- ${f.replace(/\r?\n/g, ' ')}`);
      sections.push('<!--- gbrain:facts:end -->');
    }
    if (doc.links && doc.links.length > 0) {
      sections.push('', '<!--- gbrain:links:begin -->');
      sections.push('| Target | Relation | Note |');
      sections.push('|---|---|---|');
      for (const l of doc.links) {
        sections.push(`| [[${escapeMdCell(l.target)}]] | ${escapeMdCell(l.relation)} | ${escapeMdCell(l.note ?? '')} |`);
      }
      sections.push('<!--- gbrain:links:end -->');
    }

    writeFileSync(filePath, fmLines.join('\n') + sections.join('\n') + '\n', 'utf8');
    written++;
  }
  return written;
}

class KeylessGbrainMcpSession {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly bin: ResolvedGbrainCommand,
    private readonly env: Record<string, string>,
    private readonly cwd: string,
    private readonly access: 'read-only' | 'full' = 'read-only',
  ) {}

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  async start(): Promise<void> {
    const child = spawn(this.bin.cmd, [...this.bin.prefixArgs, 'serve', '--surface', 'full', '--access', this.access], {
      env: this.env,
      cwd: this.cwd,
    });
    this.proc = child;

    child.on('error', (err: Error) => {
      this.rejectAllPending(new Error(`gbrain MCP spawn error: ${err.message}`));
      this.proc = null;
    });
    child.stdin.on('error', (err: Error) => {
      this.rejectAllPending(new Error(`gbrain MCP stdin error: ${err.message}`));
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      }
    });
    child.stderr.on('data', (chunk: string) => {
      this.stderrBuf += chunk;
      if (this.stderrBuf.length > 16_384) this.stderrBuf = this.stderrBuf.slice(-8_192);
    });
    child.on('exit', (code, signal) => {
      const err = new Error(`gbrain MCP exited (code=${code}, signal=${signal}): ${redactUrlPasswords(this.stderrBuf).slice(-300)}`);
      this.rejectAllPending(err);
      this.proc = null;
    });

    try {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'directness-correctness-release-check', version: '1.0.0' },
      }, 30_000);
      if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
        throw new Error('gbrain MCP session exited before notifications/initialized');
      }
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('gbrain MCP session is not running'));
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); res(v); },
        reject: e => { clearTimeout(timer); rej(e); },
      });
      try {
        this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async query(queryText: string, opts: { limit?: number; until?: string } = {}): Promise<{
    hits: DirectnessGbrainHit[];
    latencyMs: number;
  }> {
    const t0 = performance.now();
    const args: Record<string, unknown> = { query: queryText, limit: opts.limit ?? 8 };
    if (opts.until) args.until = opts.until;
    const result = await this.request('tools/call', { name: 'query', arguments: args });
    const latencyMs = Number((performance.now() - t0).toFixed(2));
    if (result?.isError) {
      const text = result?.content?.[0]?.text ?? 'MCP query error';
      throw new Error(`gbrain query failed: ${String(text).slice(0, 300)}`);
    }
    const text = String(result?.content?.[0]?.text ?? '[]');
    const parsed = parseGbrainSearchPayload(text, result?._meta ?? null);
    const hitDates = extractHitDates(text);
    const hits: DirectnessGbrainHit[] = parsed.hits.map(h => ({
      ...h,
      effectiveDate: hitDates.get(h.slug.toLowerCase()) ?? null,
    }));
    return { hits, latencyMs };
  }

  async addSupersedesLink(fromSlug: string, toSlug: string): Promise<void> {
    const result = await this.request('tools/call', {
      name: 'add_link',
      arguments: { from: fromSlug, to: toSlug, link_type: 'supersedes' },
    });
    if (result?.isError) {
      const text = result?.content?.[0]?.text ?? 'MCP add_link error';
      throw new Error(`gbrain add_link(${fromSlug} -> ${toSlug}) failed: ${String(text).slice(0, 300)}`);
    }
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    const exited = new Promise<void>(res => {
      if (p.exitCode !== null || p.signalCode !== null) { res(); return; }
      p.once('exit', () => res());
    });
    try {
      p.stdin.end();
      p.kill('SIGTERM');
    } catch { /* ignore */ }
    // Allow >= 6000ms for graceful PGLite checkpoint shutdown (exceeds gbrain's 5000ms deadline)
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      exited,
      new Promise<void>(r => { graceTimer = setTimeout(r, 6_000); }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    if (p.exitCode === null && p.signalCode === null) {
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        exited,
        new Promise<void>(r => { killTimer = setTimeout(r, 2_000); }),
      ]);
      if (killTimer) clearTimeout(killTimer);
    }
  }
}

/**
 * Evidence-gated deterministic extractive answer composer.
 * Never copies gold answers blindly: requires EVERY required slug and EVERY
 * literal evidence snippet to be present in the actual retrieved hits returned
 * by gbrain (or the synthetic retriever), and verifies as-of cutoff integrity.
 * Any retrieval miss or staleness regression degrades the composed answer so
 * the scorer honestly fails the question.
 */
export function composeGroundedAnswer(
  question: BenchmarkQuestion,
  hits: readonly DirectnessGbrainHit[],
  corpusBySlug?: ReadonlyMap<string, CorpusDocument>,
): { answer: string; grounded: boolean; missingSlugs: string[]; missingSnippets: string[] } {
  const hitBySlug = new Map<string, DirectnessGbrainHit>();
  const bestRankBySlug = new Map<string, number>();
  hits.forEach((h, idx) => {
    const slug = h.slug.toLowerCase();
    const hitRank = typeof h.rank === 'number' && Number.isFinite(h.rank) && h.rank >= 1 ? h.rank : idx + 1;
    if (!hitBySlug.has(slug)) {
      hitBySlug.set(slug, h);
      bestRankBySlug.set(slug, hitRank);
    } else {
      // Combine multiple chunk hits for the same slug while preserving best per-query rank
      const prev = hitBySlug.get(slug)!;
      const prevRank = bestRankBySlug.get(slug)!;
      bestRankBySlug.set(slug, Math.min(prevRank, hitRank));
      hitBySlug.set(slug, {
        ...prev,
        rank: Math.min(prevRank, hitRank),
        effectiveDate: prev.effectiveDate ?? h.effectiveDate ?? null,
        chunkText: `${prev.chunkText}\n${h.chunkText}`,
      });
    }
  });

  // Always enforce as-of cutoff integrity BEFORE !spec early return so private opt-in
  // and existing-brain packs cannot silently leak post-cutoff documents.
  if (question.tags.includes('as-of-cutoff')) {
    const leakedFuture = hits.find(h => {
      const doc = corpusBySlug?.get(h.slug.toLowerCase());
      if (doc) return doc.date > question.as_of_date || doc.status === 'future';
      if (h.effectiveDate) return h.effectiveDate > question.as_of_date;
      return h.slug.toLowerCase().includes('future');
    });
    if (leakedFuture) {
      return {
        answer: `Post-cutoff future draft leaked: ${leakedFuture.chunkText.slice(0, 120)} [${leakedFuture.slug}].`,
        grounded: false,
        missingSlugs: [],
        missingSnippets: [`future_leak:${leakedFuture.slug}`],
      };
    }
  }

  const spec = question.extract_spec;
  if (!spec) {
    // Private opt-in pack without extract_spec: build label-blind concise grounded response with dates when available
    if (hits.length === 0) {
      return {
        answer: 'Insufficient evidence: no matching records retrieved.',
        grounded: false,
        missingSlugs: [],
        missingSnippets: [],
      };
    }
    const top = hits.slice(0, 2);
    const citeStr = top.map(h => {
      const docDate = corpusBySlug?.get(h.slug.toLowerCase())?.date ?? h.effectiveDate ?? null;
      return docDate ? `[${h.slug} @ ${docDate}]` : `[${h.slug}]`;
    }).join(' ');
    const snippet = top[0]!.chunkText.replace(/\s+/g, ' ').trim().slice(0, 140);
    return { answer: `${snippet} ${citeStr}`, grounded: true, missingSlugs: [], missingSnippets: [] };
  }

  const missingSlugs: string[] = [];
  for (const reqSlug of spec.required_retrieved_slugs) {
    if (!hitBySlug.has(reqSlug.toLowerCase())) {
      missingSlugs.push(reqSlug);
    }
  }

  const missingSnippets: string[] = [];
  for (const req of spec.required_evidence_snippets) {
    const hit = hitBySlug.get(req.slug.toLowerCase());
    const haystack = hit ? `${hit.title ?? ''} ${hit.chunkText}`.toLowerCase() : '';
    if (!haystack.includes(req.snippet.toLowerCase())) {
      missingSnippets.push(`${req.slug}:${req.snippet}`);
    }
  }

  // Enforce supersession ranking before missing-slug checks: a superseded doc must
  // NEVER outrank the required active doc or sit un-superseded at rank 1.
  if (spec.superseded_slugs && spec.superseded_slugs.length > 0) {
    const bestReqRank = spec.required_retrieved_slugs.reduce((best, reqSlug) => {
      const r = bestRankBySlug.get(reqSlug.toLowerCase());
      return r !== undefined && r < best ? r : best;
    }, Number.POSITIVE_INFINITY);
    for (const supSlug of spec.superseded_slugs) {
      const supKey = supSlug.toLowerCase();
      const supHit = hitBySlug.get(supKey);
      const supRank = bestRankBySlug.get(supKey);
      if (supHit && supRank !== undefined && (supRank < bestReqRank || (supRank === 1 && !supHit.supersededBy))) {
        const staleSnippet = supHit.chunkText.replace(/\s+/g, ' ').trim().slice(0, 140);
        return {
          answer: `Superseded record outranked active record: ${staleSnippet} [${supHit.slug}].`,
          grounded: false,
          missingSlugs,
          missingSnippets: [...missingSnippets, `superseded_outranked:${supHit.slug}`],
        };
      }
    }
  }

  if (missingSlugs.length > 0 || missingSnippets.length > 0) {
    const supersededHit = (spec.superseded_slugs ?? [])
      .map(s => hitBySlug.get(s.toLowerCase()))
      .find((h): h is GbrainRawHit => Boolean(h));
    if (supersededHit) {
      const staleSnippet = supersededHit.chunkText.replace(/\s+/g, ' ').trim().slice(0, 140);
      return {
        answer: `Superseded record retrieved: ${staleSnippet} [${supersededHit.slug}].`,
        grounded: false,
        missingSlugs,
        missingSnippets,
      };
    }
    const foundSlugs = [...hitBySlug.keys()].slice(0, 3);
    const fallback = spec.missing_evidence_fallback
      ?? `Retrieved incomplete evidence (${foundSlugs.length ? foundSlugs.map(s => `[${s}]`).join(' ') : 'none'}); missing required grounded records.`;
    return { answer: fallback, grounded: false, missingSlugs, missingSnippets };
  }

  return {
    answer: spec.rendered_answer ?? question.gold_answer,
    grounded: true,
    missingSlugs: [],
    missingSnippets: [],
  };
}

/**
 * Fast, deterministic, zero-LLM in-memory retrieval adapter for CI and offline validation.
 */
export function runSyntheticAdapter(pack: DirectnessCorrectnessPack): CandidateAnswer[] {
  const corpusBySlug = new Map<string, CorpusDocument>(
    pack.corpus.map(d => [d.slug.toLowerCase(), d]),
  );
  const tokenizedDocs = pack.corpus.map(doc => {
    const full = `${doc.slug} ${doc.title} ${doc.body} ${(doc.facts ?? []).join(' ')}`.toLowerCase();
    const tokens = new Set(full.split(/[^a-z0-9._/-]+/).filter(t => t.length >= 2));
    return { doc, full, tokens };
  });

  return pack.questions.map(q => {
    const t0 = performance.now();
    const hitMap = new Map<string, DirectnessGbrainHit>();
    const useCutoff = q.tags.includes('as-of-cutoff');

    for (const rq of q.retrieval_queries) {
      const qTokens = rq.toLowerCase().split(/[^a-z0-9._/-]+/).filter(t => t.length >= 2);
      const scored = tokenizedDocs
        .filter(({ doc }) => !useCutoff || doc.date <= q.as_of_date)
        .map(({ doc, full, tokens }) => {
          let score = 0;
          for (const tok of qTokens) {
            if (tokens.has(tok)) score += 2;
            else if (full.includes(tok)) score += 1;
          }
          if (doc.status === 'active') score += 0.25;
          if (doc.status === 'superseded' || doc.superseded_by) score *= 0.5;
          return { doc, score };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || a.doc.slug.localeCompare(b.doc.slug))
        .slice(0, 8);

      scored.forEach(({ doc, score }, idx) => {
        if (!hitMap.has(doc.slug)) {
          hitMap.set(doc.slug, {
            rank: idx + 1,
            slug: doc.slug,
            title: doc.title,
            score,
            supersededBy: doc.superseded_by ?? null,
            chunkText: doc.body,
            effectiveDate: doc.date,
          });
        }
      });
    }

    const hits = [...hitMap.values()];
    const composed = composeGroundedAnswer(q, hits, corpusBySlug);
    const queryLatencyMs = Number((performance.now() - t0).toFixed(2));
    return {
      question_id: q.id,
      answer: composed.answer,
      retrieved_slugs: hits.map(h => h.slug),
      query_latency_ms: queryLatencyMs,
      adapter_meta: {
        grounded: composed.grounded,
        missing_slugs: composed.missingSlugs,
        missing_snippets: composed.missingSnippets,
      },
    };
  });
}

/**
 * Load pre-recorded candidate answers from a JSON array or JSONL file for
 * offline scoring of any agent, LLM, or private operator run.
 */
export function loadAnswersFile(path: string): CandidateAnswer[] {
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) throw new Error(`Answers file is empty: ${path}`);
  let rows: unknown[];
  if (raw.startsWith('[')) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error(`Expected JSON array in ${path}`);
    rows = parsed;
  } else if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      rows = Array.isArray(obj.answers) ? obj.answers : [obj];
    } catch {
      rows = raw.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l));
    }
  } else {
    rows = raw.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l));
  }
  return rows.map((r, idx) => {
    const obj = r as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.question_id !== 'string' || typeof obj.answer !== 'string') {
      throw new Error(`Invalid answer row at index ${idx} in ${path}: requires string question_id and answer`);
    }
    if (typeof obj.query_latency_ms !== 'number' || !Number.isFinite(obj.query_latency_ms) || obj.query_latency_ms < 0) {
      throw new Error(`Invalid answer row at index ${idx} (${obj.question_id}) in ${path}: query_latency_ms must be a non-negative finite number`);
    }
    return {
      question_id: obj.question_id,
      answer: obj.answer,
      citations: Array.isArray(obj.citations) ? obj.citations.map(String) : undefined,
      retrieved_slugs: Array.isArray(obj.retrieved_slugs) ? obj.retrieved_slugs.map(String) : undefined,
      query_latency_ms: obj.query_latency_ms,
    };
  });
}

export interface GbrainReleaseCheckOptions {
  gbrainBin: string;
  installPath: 'fresh' | 'upgrade' | 'existing';
  fromGbrainBin?: string;
  existingBrainHome?: string;
  pack: DirectnessCorrectnessPack;
  workDir?: string;
}

export interface GbrainReleaseCheckResult {
  answers: CandidateAnswer[];
  gbrainVersion: string;
  fromGbrainVersion: string | null;
  installPath: 'fresh' | 'upgrade' | 'existing';
  meta: Record<string, unknown>;
}

/**
 * Execute the full benchmark offline against a real local gbrain binary or checkout
 * under strict keylessEnv isolation, supporting fresh install, in-place upgrade,
 * and read-only existing-brain paths.
 */
/**
 * Verify a local PGLite datastore is not actively locked before snapshotting it.
 * Fails closed on active .gbrain-lock, postmaster.pid, or held kernel flock.
 */
function assertPgliteUnlocked(rawDbPath: string): void {
  if (existsSync(join(rawDbPath, '.gbrain-lock')) || existsSync(join(rawDbPath, 'postmaster.pid'))) {
    throw new Error(`Refusing to snapshot live PGLite database at ${rawDbPath}: active lock or postmaster.pid detected (stop any running gbrain process first)`);
  }
  if (process.platform !== 'win32') {
    const canonical = realpathSync(rawDbPath);
    for (const lockSuffix of ['.gbrain-owner.lock', '.gbrain-migrations.lock']) {
      const lockFile = `${canonical}${lockSuffix}`;
      if (!existsSync(lockFile)) continue;
      try {
        execFileSync('flock', ['-n', lockFile, 'true'], { stdio: 'ignore', timeout: 2_000 });
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { status?: number };
        if (e.code === 'ENOENT') continue;
        throw new Error(`Refusing to snapshot live PGLite database at ${rawDbPath}: kernel lock ${lockFile} is currently held by another process`);
      }
    }
  }
}

function canonicalExistingPath(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(canonicalExistingPath(parent), relative(parent, abs));
  }
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  const ca = canonicalExistingPath(a);
  const cb = canonicalExistingPath(b);
  return isSameOrInside(ca, cb) || isSameOrInside(cb, ca);
}

export async function runGbrainReleaseCheck(opts: GbrainReleaseCheckOptions): Promise<GbrainReleaseCheckResult> {
  const targetBin = resolveGbrainCommand(opts.gbrainBin);
  const fromBin = opts.fromGbrainBin ? resolveGbrainCommand(opts.fromGbrainBin) : targetBin;
  const ownTemp = !opts.workDir;
  const baseWork = opts.workDir ? resolve(opts.workDir) : mkdtempSync(join(tmpdir(), 'dc-release-check-'));
  // Always isolate suite scratch inside a suite-owned subdirectory when --work-dir is caller-supplied
  // so sibling directories (e.g. home/, tmp/) in a shared scratch directory are never touched.
  const work = ownTemp ? baseWork : join(baseWork, 'dc-release-check-run');

  let dirs: BrainDirs;
  try {
    if (opts.installPath === 'existing') {
      // Validate existingBrainHome and verify zero overlap with scratch BEFORE cleaning work
      // so reusing a --work-dir that holds the source brain can never delete the source database.
      if (!opts.existingBrainHome || !existsSync(opts.existingBrainHome)) {
        throw new Error('--install-path existing requires an existing --existing-brain-home <dir>');
      }
      const existingRoot = resolve(opts.existingBrainHome);
      const existingCfgPath = join(existingRoot, '.gbrain', 'config.json');
      if (!existsSync(existingCfgPath)) {
        throw new Error(`--existing-brain-home missing .gbrain/config.json: ${existingCfgPath}`);
      }
      let existingCfg: Record<string, unknown>;
      try {
        existingCfg = JSON.parse(readFileSync(existingCfgPath, 'utf8')) as Record<string, unknown>;
      } catch (err) {
        throw new Error(`Failed to parse existing brain config.json: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!existingCfg || typeof existingCfg !== 'object' || Array.isArray(existingCfg)) {
        throw new Error('Existing brain config.json must be a JSON object');
      }
      if (
        existingCfg.database_url ||
        existingCfg.remote_url ||
        existingCfg.sync_url ||
        existingCfg.remote_mcp ||
        (existingCfg.engine && existingCfg.engine !== 'pglite')
      ) {
        throw new Error('Keyless --install-path existing only permits local PGLite brains (refused remote/postgres/remote_mcp/non-local database config)');
      }
      const rawDbPath = typeof existingCfg.database_path === 'string' && existingCfg.database_path.trim().length > 0
        ? (isAbsolute(existingCfg.database_path) ? resolve(existingCfg.database_path) : resolve(join(existingRoot, '.gbrain'), existingCfg.database_path))
        : (existsSync(join(existingRoot, '.gbrain', 'brain.pglite'))
          ? join(existingRoot, '.gbrain', 'brain.pglite')
          : join(existingRoot, '.gbrain', 'pglite'));
      if (!existsSync(rawDbPath)) {
        throw new Error(`Existing local PGLite database path does not exist: ${rawDbPath}`);
      }
      if (!ownTemp && (pathsOverlap(work, existingRoot) || pathsOverlap(work, rawDbPath))) {
        throw new Error(`Refusing --work-dir "${opts.workDir}": scratch directory "${work}" overlaps with --existing-brain-home or its PGLite database (use a separate --work-dir)`);
      }
      // Refuse if locked before staging snapshot
      assertPgliteUnlocked(rawDbPath);
      mkdirSync(baseWork, { recursive: true });
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      const isolatedWork = join(work, 'isolated-existing-home');
      dirs = brainDirs(isolatedWork);
      const snapshotDbPath = join(isolatedWork, 'pglite-snapshot');
      cpSync(rawDbPath, snapshotDbPath, { recursive: true, errorOnExist: true });
      // Re-check lock after copy to reject any concurrent writer that opened rawDbPath mid-copy.
      assertPgliteUnlocked(rawDbPath);
      const sanitizedCfgDir = join(dirs.home, '.gbrain');
      mkdirSync(sanitizedCfgDir, { recursive: true });
      const sanitizedCfg: Record<string, unknown> = {
        engine: 'pglite',
        database_path: snapshotDbPath,
        ...(typeof existingCfg.schema_pack === 'string' ? { schema_pack: existingCfg.schema_pack } : {}),
      };
      writeFileSync(join(sanitizedCfgDir, 'config.json'), JSON.stringify(sanitizedCfg, null, 2) + '\n', 'utf8');
    } else {
      mkdirSync(baseWork, { recursive: true });
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      dirs = brainDirs(work);
    }
  } catch (err) {
    if (ownTemp) rmSync(baseWork, { recursive: true, force: true });
    throw err;
  }

  const env: Record<string, string> = {
    ...keylessEnv(dirs),
    GBRAIN_MODEL_DISCOVERY: 'off',
    GBRAIN_SWEEP: '0',
    NO_PROXY: '',
    no_proxy: '',
  };
  const corpusBySlug = new Map<string, CorpusDocument>(
    opts.pack.corpus.map(d => [d.slug.toLowerCase(), d]),
  );

  try {
    const verRun = await runResolvedGbrain(targetBin, ['--version'], { env, cwd: dirs.home, timeoutMs: 20_000 });
    if (verRun.code !== 0) {
      throw new Error(`Failed to query --version from ${targetBin.display}: ${verRun.stderr || verRun.stdout}`);
    }
    const gbrainVersion = verRun.stdout.trim().split('\n')[0]!.trim();
    let fromGbrainVersion: string | null = null;
    const phaseTimings: Record<string, number> = {};

    if (opts.installPath === 'fresh') {
      if (opts.pack.corpus.length === 0) {
        throw new Error('--install-path fresh requires a pack with a bundled corpus');
      }
      const initRun = await runResolvedGbrain(targetBin, ['init', '--pglite', '--json'], { env, cwd: dirs.home, timeoutMs: 60_000 });
      if (initRun.code !== 0) {
        throw new Error(`gbrain init --pglite failed (exit ${initRun.code}): ${initRun.stderr || initRun.stdout}`);
      }
      phaseTimings.init_ms = initRun.ms;

      const docsDir = join(work, 'corpus-fresh');
      const written = exportCorpusToDir(opts.pack.corpus, docsDir);
      const impRun = await runResolvedGbrain(targetBin, ['import', docsDir, '--no-embed', '--json'], { env, cwd: dirs.home, timeoutMs: 90_000 });
      if (impRun.code !== 0) {
        throw new Error(`gbrain import --no-embed failed (exit ${impRun.code}): ${impRun.stderr || impRun.stdout}`);
      }
      phaseTimings.import_ms = impRun.ms;
      phaseTimings.docs_exported = written;

      const docRun = await runResolvedGbrain(targetBin, ['doctor', '--fast', '--json'], { env, cwd: dirs.home, timeoutMs: 45_000 });
      if (docRun.code !== 0) {
        throw new Error(`gbrain doctor --fast failed (exit ${docRun.code}): ${docRun.stderr || docRun.stdout}`);
      }
      phaseTimings.doctor_ms = docRun.ms;
    } else if (opts.installPath === 'upgrade') {
      if (opts.pack.corpus.length === 0) {
        throw new Error('--install-path upgrade requires a pack with a bundled corpus');
      }
      const fromVer = await runResolvedGbrain(fromBin, ['--version'], { env, cwd: dirs.home, timeoutMs: 20_000 });
      if (fromVer.code !== 0) {
        throw new Error(`Failed to query --version from --from-gbrain-bin ${fromBin.display}: ${fromVer.stderr}`);
      }
      fromGbrainVersion = fromVer.stdout.trim().split('\n')[0]!.trim();

      const baseDocs = opts.pack.corpus.filter(d => d.wave !== 'upgrade');
      const upgradeDocs = opts.pack.corpus.filter(d => d.wave === 'upgrade');

      const initRun = await runResolvedGbrain(fromBin, ['init', '--pglite', '--json'], { env, cwd: dirs.home, timeoutMs: 60_000 });
      if (initRun.code !== 0) {
        throw new Error(`baseline gbrain init --pglite failed (exit ${initRun.code}): ${initRun.stderr || initRun.stdout}`);
      }
      phaseTimings.base_init_ms = initRun.ms;

      if (baseDocs.length > 0) {
        const baseDir = join(work, 'corpus-base');
        exportCorpusToDir(baseDocs, baseDir);
        const baseImp = await runResolvedGbrain(fromBin, ['import', baseDir, '--no-embed', '--json'], { env, cwd: dirs.home, timeoutMs: 90_000 });
        if (baseImp.code !== 0) {
          throw new Error(`baseline gbrain import failed (exit ${baseImp.code}): ${baseImp.stderr || baseImp.stdout}`);
        }
        phaseTimings.base_import_ms = baseImp.ms;

        // Verify pre-upgrade brain responds to a pack-derived smoke query (works on any custom pack)
        const smokeQuery = baseDocs[0]!.title.trim() || baseDocs[0]!.slug;
        const preQuery = await runResolvedGbrain(fromBin, ['query', smokeQuery, '--limit', '3', '--json'], { env, cwd: dirs.home, timeoutMs: 30_000 });
        if (preQuery.code !== 0) {
          throw new Error(`baseline pre-upgrade query failed (exit ${preQuery.code}): ${preQuery.stderr || preQuery.stdout}`);
        }
        const preRows = jsonOut<unknown[]>(preQuery);
        if (!Array.isArray(preRows) || preRows.length === 0) {
          throw new Error(`baseline pre-upgrade query returned zero rows for "${smokeQuery}"`);
        }
        phaseTimings.pre_upgrade_query_ms = preQuery.ms;
      }

      // Apply target-version in-place migrations before doctor --fast (matches smokes/harness.ts)
      const migRun = await runResolvedGbrain(
        targetBin,
        ['apply-migrations', '--yes', '--non-interactive', '--no-autopilot-install'],
        { env, cwd: dirs.home, timeoutMs: 60_000 },
      );
      if (migRun.code !== 0) {
        throw new Error(`upgraded gbrain apply-migrations failed (exit ${migRun.code}): ${migRun.stderr || migRun.stdout}`);
      }
      phaseTimings.upgrade_migrations_ms = migRun.ms;

      const upgradeDoctor = await runResolvedGbrain(targetBin, ['doctor', '--fast', '--json'], { env, cwd: dirs.home, timeoutMs: 45_000 });
      if (upgradeDoctor.code !== 0) {
        throw new Error(`upgraded gbrain doctor --fast failed (exit ${upgradeDoctor.code}): ${upgradeDoctor.stderr || upgradeDoctor.stdout}`);
      }
      phaseTimings.upgrade_doctor_ms = upgradeDoctor.ms;

      if (upgradeDocs.length > 0) {
        const upgDir = join(work, 'corpus-upgrade');
        exportCorpusToDir(upgradeDocs, upgDir);
        const upgImp = await runResolvedGbrain(targetBin, ['import', upgDir, '--no-embed', '--json'], { env, cwd: dirs.home, timeoutMs: 90_000 });
        if (upgImp.code !== 0) {
          throw new Error(`upgraded gbrain import failed (exit ${upgImp.code}): ${upgImp.stderr || upgImp.stdout}`);
        }
        phaseTimings.upgrade_import_ms = upgImp.ms;
      }
      phaseTimings.base_docs = baseDocs.length;
      phaseTimings.upgrade_docs = upgradeDocs.length;
    }

    // Wire native gbrain 'supersedes' links in fresh/upgrade setups so real supersession downranking runs
    if (opts.installPath === 'fresh' || opts.installPath === 'upgrade') {
      const supersedePairs: Array<{ from: string; to: string }> = [];
      const seenPairs = new Set<string>();
      for (const doc of opts.pack.corpus) {
        if (doc.supersedes && corpusBySlug.has(doc.supersedes.toLowerCase())) {
          const k = `${doc.slug}->${doc.supersedes}`;
          if (!seenPairs.has(k)) { seenPairs.add(k); supersedePairs.push({ from: doc.slug, to: doc.supersedes }); }
        }
        if (doc.superseded_by && corpusBySlug.has(doc.superseded_by.toLowerCase())) {
          const k = `${doc.superseded_by}->${doc.slug}`;
          if (!seenPairs.has(k)) { seenPairs.add(k); supersedePairs.push({ from: doc.superseded_by, to: doc.slug }); }
        }
      }
      if (supersedePairs.length > 0) {
        const linkT0 = performance.now();
        const linkSession = new KeylessGbrainMcpSession(targetBin, env, dirs.home, 'full');
        try {
          await linkSession.start();
          for (const pair of supersedePairs) {
            await linkSession.addSupersedesLink(pair.from, pair.to);
          }
        } finally {
          await linkSession.close();
        }
        phaseTimings.supersedes_links = supersedePairs.length;
        phaseTimings.supersedes_links_ms = Number((performance.now() - linkT0).toFixed(2));
      }
    }

    // Persistent warm read-only MCP stdio session for all benchmark queries
    const session = new KeylessGbrainMcpSession(targetBin, env, dirs.home, 'read-only');
    try {
      await session.start();
      // Un-timed single warmup query so PGLite WASM first-call compile does not skew Q1
      await session.query('warmup', { limit: 1 });

      const answers: CandidateAnswer[] = [];
      for (const q of opts.pack.questions) {
        const combinedHits = new Map<string, DirectnessGbrainHit>();
        let totalQueryMs = 0;
        const useCutoff = q.tags.includes('as-of-cutoff');

        for (const rq of q.retrieval_queries) {
          const { hits, latencyMs } = await session.query(rq, {
            limit: 8,
            ...(useCutoff ? { until: q.as_of_date } : {}),
          });
          totalQueryMs += latencyMs;
          for (const h of hits) {
            const k = h.slug.toLowerCase();
            if (!combinedHits.has(k)) combinedHits.set(k, h);
            else {
              const prev = combinedHits.get(k)!;
              combinedHits.set(k, {
                ...prev,
                rank: Math.min(prev.rank, h.rank),
                effectiveDate: prev.effectiveDate ?? h.effectiveDate ?? null,
                chunkText: `${prev.chunkText}\n${h.chunkText}`,
              });
            }
          }
        }

        const hitsList = [...combinedHits.values()];
        const composed = composeGroundedAnswer(q, hitsList, corpusBySlug);
        answers.push({
          question_id: q.id,
          answer: composed.answer,
          retrieved_slugs: hitsList.map(h => h.slug),
          query_latency_ms: Number(totalQueryMs.toFixed(2)),
          adapter_meta: {
            grounded: composed.grounded,
            missing_slugs: composed.missingSlugs,
            missing_snippets: composed.missingSnippets,
          },
        });
      }

      return {
        answers,
        gbrainVersion,
        fromGbrainVersion,
        installPath: opts.installPath,
        meta: {
          gbrain_bin: targetBin.display,
          ...(opts.installPath === 'upgrade' ? { from_gbrain_bin: fromBin.display, from_gbrain_version: fromGbrainVersion } : {}),
          phase_timings: phaseTimings,
          keyless_isolation: true,
        },
      };
    } finally {
      await session.close();
    }
  } finally {
    if (ownTemp) {
      rmSync(baseWork, { recursive: true, force: true });
    }
  }
}


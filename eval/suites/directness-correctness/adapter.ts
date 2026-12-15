/**
 * Keyless execution adapters for the Directness & Correctness benchmark (GST-6987):
 *   1. Synthetic in-memory deterministic adapter (--mode synthetic)
 *   2. External pre-recorded candidate answers adapter (--answers <json|jsonl>)
 *   3. Real local gbrain release-check adapter (--mode release-check --gbrain-bin <path>)
 *      supporting fresh-install, upgrade, and read-only existing-brain paths under
 *      strict hermetic keylessEnv isolation ($0.00 live API spend, zero network calls).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        res({ code: 124, stdout, stderr: `${stderr}\n[timeout after ${timeoutMs}ms]`, ms: Number((performance.now() - t0).toFixed(2)) });
      }
    }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => { if (stdout.length < 4_000_000) stdout += c; });
    proc.stderr.on('data', (c: string) => { if (stderr.length < 4_000_000) stderr += c; });
    proc.stdin.end();
    proc.on('close', code => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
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

/**
 * Export CorpusDocuments to clean Markdown files whose relative paths match
 * their frontmatter slugs (e.g. calendar/nr01-sync-a.md -> slug: calendar/nr01-sync-a).
 */
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;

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
      `type: ${doc.type}`,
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

    const sections = [`# ${doc.title}`, '', doc.body.trim()];
    if (doc.facts && doc.facts.length > 0) {
      sections.push('', '<!--- gbrain:facts:begin -->');
      for (const f of doc.facts) sections.push(`- ${f}`);
      sections.push('<!--- gbrain:facts:end -->');
    }
    if (doc.links && doc.links.length > 0) {
      sections.push('', '<!--- gbrain:links:begin -->');
      sections.push('| Target | Relation | Note |');
      sections.push('|---|---|---|');
      for (const l of doc.links) {
        sections.push(`| [[${l.target}]] | ${l.relation} | ${l.note ?? ''} |`);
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
    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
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
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrBuf += chunk.toString('utf8');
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
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async query(queryText: string, opts: { limit?: number; until?: string } = {}): Promise<{
    hits: GbrainRawHit[];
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
    return { hits: parsed.hits, latencyMs };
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
    await Promise.race([exited, new Promise<void>(r => setTimeout(r, 1_500))]);
    try {
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    } catch { /* ignore */ }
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
  hits: readonly GbrainRawHit[],
  corpusBySlug?: ReadonlyMap<string, CorpusDocument>,
): { answer: string; grounded: boolean; missingSlugs: string[]; missingSnippets: string[] } {
  const hitBySlug = new Map<string, GbrainRawHit>();
  const hitIndexBySlug = new Map<string, number>();
  hits.forEach((h, idx) => {
    const slug = h.slug.toLowerCase();
    if (!hitBySlug.has(slug)) {
      hitBySlug.set(slug, h);
      hitIndexBySlug.set(slug, idx);
    } else {
      // Combine multiple chunk hits for the same slug while preserving earliest rank
      const prev = hitBySlug.get(slug)!;
      hitBySlug.set(slug, {
        ...prev,
        chunkText: `${prev.chunkText}\n${h.chunkText}`,
      });
    }
  });

  const spec = question.extract_spec;
  if (!spec) {
    // Private opt-in pack without extract_spec: build concise grounded response from top retrieved hits
    if (hits.length === 0) {
      return {
        answer: question.abstention_expected
          ? 'Insufficient evidence: no matching records were retrieved from the brain.'
          : 'No matching records retrieved.',
        grounded: false,
        missingSlugs: [],
        missingSnippets: [],
      };
    }
    const top = hits.slice(0, 2);
    const citeStr = top.map(h => `[${h.slug}]`).join(' ');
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

  // On as-of cutoff questions, fail honestly if a post-cutoff document leaked into hits
  if (question.tags.includes('as-of-cutoff')) {
    const leakedFuture = hits.find(h => {
      const doc = corpusBySlug?.get(h.slug.toLowerCase());
      if (doc) return doc.date > question.as_of_date || doc.status === 'future';
      return h.slug.toLowerCase().includes('future');
    });
    if (leakedFuture) {
      return {
        answer: `Post-cutoff future draft leaked: ${leakedFuture.chunkText.slice(0, 120)} [${leakedFuture.slug}].`,
        grounded: false,
        missingSlugs,
        missingSnippets: [...missingSnippets, `future_leak:${leakedFuture.slug}`],
      };
    }
  }

  // Enforce supersession ranking before missing-slug checks: a superseded doc must
  // NEVER outrank the required active doc or sit un-superseded at rank 1.
  if (spec.superseded_slugs && spec.superseded_slugs.length > 0) {
    const bestReqIndex = spec.required_retrieved_slugs.reduce((best, reqSlug) => {
      const idx = hitIndexBySlug.get(reqSlug.toLowerCase());
      return idx !== undefined && idx < best ? idx : best;
    }, Number.POSITIVE_INFINITY);
    for (const supSlug of spec.superseded_slugs) {
      const supKey = supSlug.toLowerCase();
      const supHit = hitBySlug.get(supKey);
      const supIdx = hitIndexBySlug.get(supKey);
      if (supHit && supIdx !== undefined && (supIdx < bestReqIndex || (supIdx === 0 && !supHit.supersededBy))) {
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
    const hitMap = new Map<string, GbrainRawHit>();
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
export async function runGbrainReleaseCheck(opts: GbrainReleaseCheckOptions): Promise<GbrainReleaseCheckResult> {
  const targetBin = resolveGbrainCommand(opts.gbrainBin);
  const fromBin = opts.fromGbrainBin ? resolveGbrainCommand(opts.fromGbrainBin) : targetBin;
  const ownTemp = !opts.workDir;
  const work = opts.workDir ? resolve(opts.workDir) : mkdtempSync(join(tmpdir(), 'dc-release-check-'));
  mkdirSync(work, { recursive: true });

  let dirs: BrainDirs;
  if (opts.installPath === 'existing') {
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
    if (existingCfg.database_url || existingCfg.remote_url || existingCfg.sync_url || (existingCfg.engine && existingCfg.engine !== 'pglite')) {
      throw new Error('Keyless --install-path existing only permits local PGLite brains (refused remote/postgres/non-local database config)');
    }
    const rawDbPath = typeof existingCfg.database_path === 'string' && existingCfg.database_path.trim().length > 0
      ? (isAbsolute(existingCfg.database_path) ? resolve(existingCfg.database_path) : resolve(join(existingRoot, '.gbrain'), existingCfg.database_path))
      : (existsSync(join(existingRoot, '.gbrain', 'brain.pglite'))
        ? join(existingRoot, '.gbrain', 'brain.pglite')
        : join(existingRoot, '.gbrain', 'pglite'));
    if (!existsSync(rawDbPath)) {
      throw new Error(`Existing local PGLite database path does not exist: ${rawDbPath}`);
    }
    // Build a sanitized isolated GBRAIN_HOME pointing ONLY at the local PGLite DB:
    // strips .env secrets, API keys, provider_base_urls, and remote/sync settings.
    const isolatedWork = join(work, 'isolated-existing-home');
    rmSync(isolatedWork, { recursive: true, force: true });
    dirs = brainDirs(isolatedWork);
    const sanitizedCfgDir = join(dirs.home, '.gbrain');
    mkdirSync(sanitizedCfgDir, { recursive: true });
    const sanitizedCfg: Record<string, unknown> = {
      engine: 'pglite',
      database_path: rawDbPath,
      ...(typeof existingCfg.schema_pack === 'string' ? { schema_pack: existingCfg.schema_pack } : {}),
    };
    writeFileSync(join(sanitizedCfgDir, 'config.json'), JSON.stringify(sanitizedCfg, null, 2) + '\n', 'utf8');
  } else {
    // Clean any stale subdirs when caller reuses --work-dir on fresh/upgrade runs
    for (const sub of ['corpus-fresh', 'corpus-base', 'corpus-upgrade', 'gbrain-home', 'home', 'tmp', 'xdg-config', 'xdg-data', 'xdg-cache']) {
      rmSync(join(work, sub), { recursive: true, force: true });
    }
    dirs = brainDirs(work);
  }

  const env: Record<string, string> = {
    ...keylessEnv(dirs),
    GBRAIN_MODEL_DISCOVERY: 'off',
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
        const combinedHits = new Map<string, GbrainRawHit>();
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
              combinedHits.set(k, { ...prev, chunkText: `${prev.chunkText}\n${h.chunkText}` });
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
      rmSync(work, { recursive: true, force: true });
    }
  }
}


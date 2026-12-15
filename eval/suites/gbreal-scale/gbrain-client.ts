/**
 * Real shipping GBrain v0.60.844.0 CLI + persistent warm MCP stdio client.
 *
 * Enforces:
 *   - Unmodified pinned checkout verification (HEAD commit SHA, tree SHA, clean git status, CLI version).
 *   - Real PG16 + pgvector DB lifecycle strictly via supported GBrain CLI commands.
 *   - Zero harness-side re-ranking, zero answer injection, zero direct SQL bypasses for retrieval.
 *   - Fail-closed assertion that `gbrain-v060844-query-voyage` runs real vector + rerank with
 *     `_meta.vector_enabled === true` and zero `reranker_skipped` / `vector_degraded` degradation.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  HERMETIC_KEY_PATTERN,
  HERMETIC_STRIPPED_KEYS,
  redactUrlPasswords,
} from '../../runner/hermetic-env.ts';
import {
  GBREAL_PIN,
  type GbrainQueryMeta,
  type GbrainRawHit,
} from './types.ts';

export interface GbrainPinVerification {
  checkoutDir: string;
  headSha: string;
  treeSha: string;
  dirtyFiles: string[];
  cliVersion: string;
  verified: true;
}

export function verifyPinnedGbrainCheckout(checkoutDir: string): GbrainPinVerification {
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkoutDir, encoding: 'utf8' }).trim();
  if (headSha !== GBREAL_PIN.commitSha) {
    throw new Error(`Pinned GBrain HEAD mismatch: got ${headSha}, expected ${GBREAL_PIN.commitSha}`);
  }
  const treeSha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: checkoutDir, encoding: 'utf8' }).trim();
  if (treeSha !== GBREAL_PIN.treeSha) {
    throw new Error(`Pinned GBrain tree mismatch: got ${treeSha}, expected ${GBREAL_PIN.treeSha}`);
  }
  const porcelain = execFileSync('git', ['status', '--porcelain'], { cwd: checkoutDir, encoding: 'utf8' }).trim();
  const dirtyFiles = porcelain ? porcelain.split('\n').filter(Boolean) : [];
  if (dirtyFiles.length > 0) {
    throw new Error(`Pinned GBrain checkout is modified (dirty files: ${dirtyFiles.slice(0, 5).join(', ')})`);
  }
  const cliPath = join(checkoutDir, 'src/cli.ts');
  const cliVersion = execFileSync('bun', [cliPath, '--version'], { encoding: 'utf8' }).trim();
  if (cliVersion !== GBREAL_PIN.cliVersion) {
    throw new Error(`Pinned GBrain CLI version mismatch: got "${cliVersion}", expected "${GBREAL_PIN.cliVersion}"`);
  }
  return { checkoutDir, headSha, treeSha, dirtyFiles, cliVersion, verified: true };
}

const EXTRA_STRIPPED_KEYS = new Set<string>([
  ...HERMETIC_STRIPPED_KEYS,
  'VOYAGE_BASE_URL',
  'PARTICLE_API_KEY',
  'AGENTRUN_API_KEY',
  'AGENTRUN_BASE_URL',
  'UBICLOUD_API_KEY',
  'DATABASE_URL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'SUPABASE_ACCESS_TOKEN',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]);

const EXTRA_STRIPPED_PATTERNS = [
  HERMETIC_KEY_PATTERN,
  /^GBRAIN_/,
  /^PG(HOST|PORT|USER|PASSWORD|DATABASE|PASSFILE|SERVICE|OPTIONS|SSL)/,
  /(_BASE_URL|_TOKEN|_SECRET)$/,
];

/**
 * Build an isolated subprocess environment that strips all ambient provider credentials,
 * database URLs, and GBRAIN_* overrides, pinning both HOME and GBRAIN_HOME to homeDir
 * before applying explicit `envExtra`.
 */
export function buildIsolatedChildEnv(
  homeDir: string,
  envExtra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (EXTRA_STRIPPED_KEYS.has(k) || EXTRA_STRIPPED_PATTERNS.some(re => re.test(k))) {
      delete env[k];
    }
  }
  env.HOME = env.GBRAIN_HOME = resolve(homeDir);
  if (envExtra) {
    for (const [k, v] of Object.entries(envExtra)) {
      env[k] = v;
    }
  }
  return env;
}

export function runGbrainCli(
  checkoutDir: string,
  homeDir: string,
  args: string[],
  opts: { envExtra?: Record<string, string>; timeoutMs?: number } = {},
): { stdout: string; stderr: string; wallMs: number } {
  mkdirSync(homeDir, { recursive: true });
  const cliPath = join(checkoutDir, 'src/cli.ts');
  const started = performance.now();
  const env = buildIsolatedChildEnv(homeDir, opts.envExtra);
  try {
    const stdout = execFileSync('bun', [cliPath, ...args], {
      env,
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
      timeout: opts.timeoutMs ?? 3_600_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', wallMs: Number((performance.now() - started).toFixed(2)) };
  } catch (err) {
    if (err instanceof Error) {
      err.message = redactUrlPasswords(err.message);
      if (err.stack) err.stack = redactUrlPasswords(err.stack);
      const e = err as { stdout?: unknown; stderr?: unknown; output?: unknown };
      if (typeof e.stdout === 'string') e.stdout = redactUrlPasswords(e.stdout);
      else if (Buffer.isBuffer(e.stdout)) e.stdout = redactUrlPasswords(e.stdout.toString('utf8'));
      if (typeof e.stderr === 'string') e.stderr = redactUrlPasswords(e.stderr);
      else if (Buffer.isBuffer(e.stderr)) e.stderr = redactUrlPasswords(e.stderr.toString('utf8'));
      if (Array.isArray(e.output)) e.output = e.output.map(v => (typeof v === 'string' ? redactUrlPasswords(v) : Buffer.isBuffer(v) ? redactUrlPasswords(v.toString('utf8')) : v));
    }
    throw err;
  }
}

export async function runGbrainCliAsync(
  checkoutDir: string,
  homeDir: string,
  args: string[],
  opts: { envExtra?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; wallMs: number }> {
  mkdirSync(homeDir, { recursive: true });
  const cliPath = join(checkoutDir, 'src/cli.ts');
  const started = performance.now();
  const env = buildIsolatedChildEnv(homeDir, opts.envExtra);
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [cliPath, ...args], { env });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          if (!settled) {
            settled = true;
            child.kill('SIGKILL');
            reject(new Error(`gbrain ${args[0] ?? ''} timed out after ${opts.timeoutMs}ms`));
          }
        }, opts.timeoutMs)
      : null;

    child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        err.message = redactUrlPasswords(err.message);
        if (err.stack) err.stack = redactUrlPasswords(err.stack);
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          stdout: redactUrlPasswords(stdout),
          stderr: redactUrlPasswords(stderr),
          exitCode: code ?? 1,
          wallMs: Number((performance.now() - started).toFixed(2)),
        });
      }
    });
  });
}

/**
 * Extract the last JSON object/array from CLI output (skipping any progress lines).
 */
export function parseTrailingJson<T = unknown>(raw: string): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const idxObj = trimmed.lastIndexOf('\n{');
    const idxArr = trimmed.lastIndexOf('\n[');
    const idx = Math.max(idxObj, idxArr);
    if (idx >= 0) {
      return JSON.parse(trimmed.slice(idx + 1)) as T;
    }
    const firstBrace = trimmed.indexOf('{');
    if (firstBrace >= 0) {
      return JSON.parse(trimmed.slice(firstBrace)) as T;
    }
    throw new Error(`Failed to parse JSON from GBrain CLI output: ${trimmed.slice(0, 300)}`);
  }
}

/**
 * Parse raw MCP JSON payload returned by real GBrain `query` or `search` into structured hits + _meta.
 * Zero re-ranking or filtering: preserves GBrain's exact order, scores, snippets, and superseded_by tags.
 */
export function parseGbrainSearchPayload(rawText: string, rpcMeta?: Record<string, unknown> | null): {
  hits: GbrainRawHit[];
  meta: GbrainQueryMeta;
  rawSha256: string;
} {
  const rawSha256 = createHash('sha256').update(rawText, 'utf8').digest('hex');
  // GBrain MCP content[0].text holds the JSON payload; fallback to first line if notices were concatenated.
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const firstLine = rawText.split('\n').find(l => l.trim().startsWith('[') || l.trim().startsWith('{')) ?? rawText;
    parsed = JSON.parse(firstLine);
  }

  let rows: unknown[] = [];
  let rawMeta: Record<string, unknown> | null = null;
  if (rpcMeta && typeof rpcMeta === 'object') {
    const retrieval = (rpcMeta as Record<string, unknown>).retrieval;
    rawMeta = retrieval && typeof retrieval === 'object' ? (retrieval as Record<string, unknown>) : rpcMeta;
  }
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (obj.error !== undefined && obj.error !== null && obj.error !== false) {
      const errDesc = typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error);
      throw new Error(`GBrain MCP tool returned error "${errDesc}": ${String(obj.message ?? '')}`);
    }
    if (Array.isArray(obj.results)) rows = obj.results;
    else if (Array.isArray(obj.rows)) rows = obj.rows;
    else if (Array.isArray(obj.hits)) rows = obj.hits;
    else {
      throw new Error(`Unrecognized GBrain MCP search payload shape (keys=${Object.keys(obj).join(',')})`);
    }
    if (!rawMeta) {
      if (obj._meta && typeof obj._meta === 'object') {
        rawMeta = obj._meta as Record<string, unknown>;
      } else if (obj.meta && typeof obj.meta === 'object') {
        rawMeta = obj.meta as Record<string, unknown>;
      }
    }
  } else {
    throw new Error(`Unrecognized GBrain MCP search payload type: ${typeof parsed}`);
  }

  const hits: GbrainRawHit[] = rows.map((row, idx) => {
    const r = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
    const slug = String(r.slug ?? r.page_slug ?? '');
    const title = typeof r.title === 'string' ? r.title : null;
    const score = typeof r.score === 'number' && Number.isFinite(r.score) ? Number(r.score.toFixed(6)) : null;
    const supersededBy = typeof r.superseded_by === 'string' && r.superseded_by.length > 0 ? r.superseded_by : null;
    const chunkText = String(r.chunk_text ?? r.snippet ?? r.compiled_truth ?? r.content ?? '');
    return {
      rank: idx + 1,
      slug,
      title,
      score,
      supersededBy,
      chunkText,
    };
  });

  const vectorEnabled = typeof rawMeta?.vector_enabled === 'boolean' ? rawMeta.vector_enabled : null;
  const expansionApplied = typeof rawMeta?.expansion_applied === 'boolean' ? rawMeta.expansion_applied : null;
  const degraded = Array.isArray(rawMeta?.degraded)
    ? (rawMeta!.degraded as Array<{ stage?: string; reason?: string; [k: string]: unknown }>)
    : [];

  return {
    hits,
    meta: { vectorEnabled, degraded, expansionApplied, rawMeta },
    rawSha256,
  };
}

/**
 * Fail-closed guard for Arm 4 (gbrain-v060844-query-voyage): refuses any silent vector
 * or reranker degradation so Voyage results can never silently fall back to keyless FTS.
 */
const ALLOWED_NON_VOYAGE_DEGRADED_STAGES = new Set(['keyword_candidates_incomplete']);

export function assertNonDegradedVoyageQuery(meta: GbrainQueryMeta, taskId: string): void {
  if (meta.vectorEnabled !== true) {
    throw new Error(`Voyage arm vector_enabled is not true on ${taskId} (got ${String(meta.vectorEnabled)})`);
  }
  for (const d of meta.degraded) {
    if (!d || typeof d !== 'object') {
      throw new Error(`Unrecognized Voyage degradation entry on ${taskId}: ${String(d)}`);
    }
    const stage = String(d.stage ?? '').toLowerCase();
    const reason = String(d.reason ?? '').toLowerCase();
    if (!ALLOWED_NON_VOYAGE_DEGRADED_STAGES.has(stage)) {
      throw new Error(`Silent Voyage degradation detected on ${taskId}: stage="${stage}" reason="${reason}"`);
    }
  }
}

/**
 * Serialize real GBrain retrieval hits faithfully into prompt contextText without any
 * harness-side re-ranking, supersession computation, or 1-hop citation expansion.
 * Includes `superseded_by=...` strictly when real GBrain v0.60.844.0 returned that field.
 */
export function formatGbrainHitsToContext(
  hits: readonly GbrainRawHit[],
  maxContextTokens = 4_096,
): { contextText: string; estTokens: number; accessedEventIds: string[] } {
  const maxChars = maxContextTokens * 3; // conservative BPE guard (~3 chars/token)
  const blocks: string[] = [];
  const accessed: string[] = [];
  let chars = 0;

  for (const h of hits) {
    const sup = h.supersededBy ? ` superseded_by=${h.supersededBy}` : '';
    const scoreStr = h.score !== null ? ` score=${h.score.toFixed(4)}` : '';
    let block = `[rank=${h.rank} ${h.slug}${scoreStr}${sup}]\n${h.chunkText.trim()}`;
    if (blocks.length === 0 && block.length > maxChars) {
      block = block.slice(0, maxChars);
    } else if (chars + block.length + 2 > maxChars && blocks.length > 0) {
      break;
    }
    blocks.push(block);
    chars += block.length + 2;
    if (h.slug) accessed.push(h.slug);
  }

  const contextText = blocks.join('\n\n');
  const estTokens = Math.ceil(contextText.length / 3.5);
  return { contextText, estTokens, accessedEventIds: [...new Set(accessed)] };
}

/**
 * Persistent warm MCP stdio client driving real `gbrain serve --stdio-member <member> --surface full`.
 */
export class WarmGbrainMcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private stdoutBuf = '';
  private stderrBuf = '';
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly checkoutDir: string,
    private readonly homeDir: string,
    private readonly opts: {
      stdioMember?: string;
      surface?: 'full' | 'starter';
      envExtra?: Record<string, string>;
    } = {},
  ) {}

  async start(): Promise<void> {
    if (this.proc) return;
    const cliPath = join(this.checkoutDir, 'src/cli.ts');
    const args = [cliPath, 'serve', '--surface', this.opts.surface ?? 'full'];
    if (this.opts.stdioMember) {
      args.push('--stdio-member', this.opts.stdioMember);
    }
    const env = buildIsolatedChildEnv(this.homeDir, this.opts.envExtra);
    const child = spawn('bun', args, { env });
    this.proc = child;

    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`MCP JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrBuf += chunk.toString('utf8');
      if (this.stderrBuf.length > 16_384) this.stderrBuf = this.stderrBuf.slice(-8_192);
    });

    child.stdin.on('error', (stdinErr) => {
      const err = new Error(`Warm GBrain MCP stdin error: ${redactUrlPasswords(stdinErr.message)}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });

    child.on('error', (spawnErr) => {
      const err = new Error(`Warm GBrain MCP spawn error: ${redactUrlPasswords(spawnErr.message)}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      this.proc = null;
    });

    child.on('exit', (code, signal) => {
      const err = new Error(`Warm GBrain MCP exited unexpectedly (code=${code}, signal=${signal}): ${redactUrlPasswords(this.stderrBuf).slice(-400)}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      this.proc = null;
    });

    try {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gbreal-279732', version: '1.0.0' },
      });
      this.notify('notifications/initialized', {});
    } catch (initErr) {
      await this.close();
      throw initErr;
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) throw new Error('WarmGbrainMcpClient not started');
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('WarmGbrainMcpClient not started'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP request ${method} (id=${id}) timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<{
    text: string;
    notices: string[];
    rpcMeta: Record<string, unknown> | null;
    isError: boolean;
    latencyMs: number;
  }> {
    const started = performance.now();
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const latencyMs = Number((performance.now() - started).toFixed(2));
    const contentItems: string[] = Array.isArray(res?.content)
      ? res.content.map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
      : [JSON.stringify(res ?? {})];
    const text = contentItems[0] ?? '';
    const notices = contentItems.slice(1).filter(Boolean);
    const rpcMeta = res?._meta && typeof res._meta === 'object' ? (res._meta as Record<string, unknown>) : null;
    return { text, notices, rpcMeta, isError: Boolean(res?.isError), latencyMs };
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    const exited = new Promise<void>((resolve) => {
      if (p.exitCode !== null || p.signalCode !== null) {
        resolve();
        return;
      }
      p.once('exit', () => resolve());
    });
    try {
      p.stdin.end();
      p.kill('SIGTERM');
    } catch {
      // ignore
    }
    const timer = setTimeout(() => {
      try {
        if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 1_000);
    await Promise.race([exited, new Promise<void>(r => setTimeout(r, 1_500))]);
    clearTimeout(timer);
  }
}

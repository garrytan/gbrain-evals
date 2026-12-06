#!/usr/bin/env bun
/**
 * Eval hygiene gates aligned with R149 and R44 (GST-5402).
 *
 * Three fail-closed eval-integrity gates:
 *
 *   1. Memory-probe pre-warm gate (`runMemoryProbeGate` / `assertMemoryProbeReady`):
 *      Verifies the gbrain MCP server or daemon responds cleanly before timed
 *      turns start so attach/cold-start latency is never measured as retrieval
 *      failure. Fails closed on timeout, protocol error, unhealthy response,
 *      missing required tools, or missing corpus sentinel.
 *
 *   2. CLI-blocking in no-gbrain control arms (`createNoGbrainCliGuard`,
 *      `auditControlArmCommand`, `auditControlArmToolCall`,
 *      `auditControlArmTranscript`):
 *      Blocks accidental `gbrain` CLI or MCP invocation in no-gbrain control
 *      arms via a sanitized PATH shim directory, PreToolUse hook, synchronous
 *      command/tool guard, and post-hoc transcript auditor, while explicitly
 *      preserving the honest `grep+read` baseline (R44).
 *
 *   3. Harness split enforcement (`validateHarnessSplit` / `assertHarnessSplit`):
 *      Explicit typed and runtime run-mode guard keeping `ab-new-vs-baseline`
 *      (both arms gbrain-on, isolating a retrieval PR) strictly separate from
 *      `with-vs-without` adoption runs.
 *
 * Pure local hygiene module: makes zero paid API or network calls.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseStreamJsonTranscript, parseToolNamespace } from './transcript-context-metrics.ts';

export const EVAL_HYGIENE_SCHEMA = 'gbrain-evals/eval-hygiene/v1' as const;

export type EvalHygieneErrorCode =
  | 'PROBE_TIMEOUT'
  | 'PROBE_ERROR'
  | 'PROBE_UNHEALTHY'
  | 'PROBE_MISSING_TOOLS'
  | 'PROBE_MISSING_SENTINEL'
  | 'INVALID_PROBE_CONFIG'
  | 'INVALID_BINARY_NAME'
  | 'CLI_BLOCKED_IN_CONTROL_ARM'
  | 'TOOL_BLOCKED_IN_CONTROL_ARM'
  | 'CONTROL_ARM_CONTAMINATED'
  | 'BASELINE_TOOLS_UNAVAILABLE'
  | 'HARNESS_SPLIT_VIOLATION';

export class EvalHygieneError extends Error {
  constructor(
    readonly code: EvalHygieneErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'EvalHygieneError';
  }
}

// ─── Gate 1: Memory-Probe Pre-Warm Gate ──────────────────────────────

export type MemoryProbeKind = 'mcp-stdio' | 'http-daemon' | 'cli' | 'custom';

export interface MemoryProbeResponse {
  ok: boolean;
  ready?: boolean;
  server_version?: string | null;
  advertised_tools?: readonly string[];
  response_text?: string;
  error?: string;
  meta?: Record<string, unknown>;
}

export type MemoryProbeFn = (signal: AbortSignal) => Promise<MemoryProbeResponse>;

export interface MemoryProbeOptions {
  probe: MemoryProbeFn;
  probeKind?: MemoryProbeKind;
  /** Per-attempt timeout in milliseconds. Default 10_000. Must be finite > 0. */
  timeoutMs?: number;
  /** Maximum attempts before failing closed. Default 1. Must be integer >= 1. */
  maxAttempts?: number;
  /** Delay between retry attempts in milliseconds. Default 250. Must be finite >= 0. */
  retryDelayMs?: number;
  /** Overall wall-clock cap across all attempts in milliseconds. */
  totalTimeoutMs?: number;
  /** Tools that must appear in `advertised_tools` for the probe to pass. */
  requiredTools?: readonly string[];
  /** Substring that must appear in `response_text` (e.g., a known corpus sentinel). */
  expectedSentinel?: string;
  /** Minimum UTF-8 bytes required in `response_text`. */
  minResponseBytes?: number;
  /** Injectable clock for deterministic testing (ms since epoch). */
  now?: () => number;
}

export type MemoryProbeStatusCode =
  | 'OK'
  | 'PROBE_TIMEOUT'
  | 'PROBE_ERROR'
  | 'PROBE_UNHEALTHY'
  | 'PROBE_MISSING_TOOLS'
  | 'PROBE_MISSING_SENTINEL'
  | 'INVALID_PROBE_CONFIG';

export interface MemoryProbeResult {
  passed: boolean;
  warmed: boolean;
  code: MemoryProbeStatusCode;
  reason: string;
  probe_kind: MemoryProbeKind;
  attempts: number;
  elapsed_ms: number;
  server_version: string | null;
  advertised_tools: string[];
  missing_tools: string[];
  checked_at: string;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolveTimer => {
    setTimeout(resolveTimer, ms);
  });
}

async function runSingleProbeAttempt(
  probe: MemoryProbeFn,
  timeoutMs: number,
): Promise<{ timedOut: boolean; response?: MemoryProbeResponse; error?: string }> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const probePromise = Promise.resolve().then(() => probe(controller.signal));
  // Ensure late rejections after a timeout never leak as unhandled promise rejections.
  probePromise.catch(() => {});

  const timeoutPromise = new Promise<'__timeout__'>(resolveTimeout => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`memory probe timed out after ${timeoutMs}ms`));
      resolveTimeout('__timeout__');
    }, timeoutMs);
  });

  try {
    const winner = await Promise.race([probePromise, timeoutPromise]);
    if (winner === '__timeout__' || timedOut) {
      return { timedOut: true, error: `memory probe timed out after ${timeoutMs}ms` };
    }
    return { timedOut: false, response: winner };
  } catch (err) {
    if (timedOut || controller.signal.aborted) {
      return { timedOut: true, error: `memory probe aborted after ${timeoutMs}ms` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { timedOut: false, error: msg };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Verifies gbrain MCP/daemon responds cleanly before timed eval turns begin.
 * Always fails closed on timeout, thrown errors, unhealthy status, or missing
 * required tools / sentinel.
 */
export async function runMemoryProbeGate(options: MemoryProbeOptions): Promise<MemoryProbeResult> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const probeKind: MemoryProbeKind = options.probeKind ?? 'custom';
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxAttempts = options.maxAttempts ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const defaultTotal = timeoutMs * Math.max(1, maxAttempts) + retryDelayMs * Math.max(0, maxAttempts - 1);
  const totalTimeoutMs = options.totalTimeoutMs ?? defaultTotal;
  const requiredTools = [...(options.requiredTools ?? [])];

  const makeFail = (
    code: Exclude<MemoryProbeStatusCode, 'OK'>,
    reason: string,
    attempts: number,
    extra: Partial<Pick<MemoryProbeResult, 'server_version' | 'advertised_tools' | 'missing_tools'>> = {},
  ): MemoryProbeResult => ({
    passed: false,
    warmed: false,
    code,
    reason,
    probe_kind: probeKind,
    attempts,
    elapsed_ms: Math.max(0, now() - startedAt),
    server_version: extra.server_version ?? null,
    advertised_tools: extra.advertised_tools ?? [],
    missing_tools: extra.missing_tools ?? [],
    checked_at: new Date(now()).toISOString(),
  });

  if (typeof options.probe !== 'function') {
    return makeFail('INVALID_PROBE_CONFIG', 'probe must be a function', 0);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return makeFail('INVALID_PROBE_CONFIG', `timeoutMs must be finite > 0 (got ${timeoutMs})`, 0);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    return makeFail('INVALID_PROBE_CONFIG', `maxAttempts must be an integer >= 1 (got ${maxAttempts})`, 0);
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    return makeFail('INVALID_PROBE_CONFIG', `retryDelayMs must be finite >= 0 (got ${retryDelayMs})`, 0);
  }
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) {
    return makeFail('INVALID_PROBE_CONFIG', `totalTimeoutMs must be finite > 0 (got ${totalTimeoutMs})`, 0);
  }

  let lastFailure: MemoryProbeResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsed = Math.max(0, now() - startedAt);
    const remaining = totalTimeoutMs - elapsed;
    if (remaining <= 0) {
      return lastFailure ?? makeFail('PROBE_TIMEOUT', `memory probe exceeded totalTimeoutMs (${totalTimeoutMs}ms)`, attempt - 1);
    }

    const attemptBudget = Math.min(timeoutMs, remaining);
    const outcome = await runSingleProbeAttempt(options.probe, attemptBudget);

    if (outcome.timedOut) {
      lastFailure = makeFail('PROBE_TIMEOUT', outcome.error ?? `memory probe timed out on attempt ${attempt}`, attempt);
    } else if (outcome.error !== undefined) {
      lastFailure = makeFail('PROBE_ERROR', `memory probe threw on attempt ${attempt}: ${outcome.error}`, attempt);
    } else if (!outcome.response || typeof outcome.response !== 'object') {
      lastFailure = makeFail('PROBE_UNHEALTHY', 'memory probe returned an empty or non-object response', attempt);
    } else {
      const resp = outcome.response;
      const advertised = Array.isArray(resp.advertised_tools) ? resp.advertised_tools.map(String) : [];
      const serverVersion = typeof resp.server_version === 'string' && resp.server_version.length > 0
        ? resp.server_version
        : null;

      if (resp.ok !== true || resp.ready === false || (typeof resp.error === 'string' && resp.error.trim().length > 0)) {
        const detail = resp.error ? `: ${resp.error}` : '';
        lastFailure = makeFail('PROBE_UNHEALTHY', `memory probe reported unhealthy/not-ready state${detail}`, attempt, {
          server_version: serverVersion,
          advertised_tools: advertised,
        });
      } else {
        const advertisedSet = new Set(advertised.map(t => parseToolNamespace(t).verb));
        const advertisedRawSet = new Set(advertised);
        const missingTools = requiredTools.filter(
          req => !advertisedRawSet.has(req) && !advertisedSet.has(parseToolNamespace(req).verb),
        );

        if (missingTools.length > 0) {
          lastFailure = makeFail(
            'PROBE_MISSING_TOOLS',
            `memory probe missing required tool(s): ${missingTools.join(', ')}`,
            attempt,
            { server_version: serverVersion, advertised_tools: advertised, missing_tools: missingTools },
          );
        } else {
          const text = typeof resp.response_text === 'string' ? resp.response_text : '';
          if (options.expectedSentinel && !text.includes(options.expectedSentinel)) {
            lastFailure = makeFail(
              'PROBE_MISSING_SENTINEL',
              `memory probe response missing expected sentinel "${options.expectedSentinel}"`,
              attempt,
              { server_version: serverVersion, advertised_tools: advertised },
            );
          } else if (
            typeof options.minResponseBytes === 'number'
            && options.minResponseBytes > 0
            && Buffer.byteLength(text, 'utf8') < options.minResponseBytes
          ) {
            lastFailure = makeFail(
              'PROBE_UNHEALTHY',
              `memory probe response too short (${Buffer.byteLength(text, 'utf8')}B < ${options.minResponseBytes}B)`,
              attempt,
              { server_version: serverVersion, advertised_tools: advertised },
            );
          } else {
            return {
              passed: true,
              warmed: true,
              code: 'OK',
              reason: `memory probe succeeded in ${Math.max(0, now() - startedAt)}ms (attempt ${attempt}/${maxAttempts})`,
              probe_kind: probeKind,
              attempts: attempt,
              elapsed_ms: Math.max(0, now() - startedAt),
              server_version: serverVersion,
              advertised_tools: advertised,
              missing_tools: [],
              checked_at: new Date(now()).toISOString(),
            };
          }
        }
      }
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      const remAfter = totalTimeoutMs - Math.max(0, now() - startedAt);
      if (remAfter <= 0) break;
      await sleepMs(Math.min(retryDelayMs, remAfter));
    }
  }

  return lastFailure ?? makeFail('PROBE_UNHEALTHY', 'memory probe failed', maxAttempts);
}

/** Fail-closed wrapper around `runMemoryProbeGate`: throws `EvalHygieneError` unless ready. */
export async function assertMemoryProbeReady(options: MemoryProbeOptions): Promise<MemoryProbeResult> {
  const result = await runMemoryProbeGate(options);
  if (!result.passed) {
    throw new EvalHygieneError(
      result.code === 'OK' ? 'PROBE_UNHEALTHY' : result.code,
      `Memory-probe pre-warm gate failed (${result.code}): ${result.reason}`,
      { result },
    );
  }
  return result;
}

export interface McpStdioProbeConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  probeToolCall?: { name: string; arguments?: Record<string, unknown> };
  maxBufferBytes?: number;
}

/**
 * Built-in MCP stdio JSON-RPC pre-warm probe: runs `initialize` -> `notifications/initialized`
 * -> `tools/list` (plus optional read-only `tools/call`) and always tears down its child process.
 */
export function createMcpStdioProbe(config: McpStdioProbeConfig): MemoryProbeFn {
  const maxBuf = config.maxBufferBytes ?? 4 * 1024 * 1024;
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (signal.aborted) {
      return { ok: false, ready: false, error: 'probe aborted before start' };
    }

    const proc = spawn(config.command, [...(config.args ?? [])], {
      env: config.env ?? process.env,
      cwd: config.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map<number, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>();
    let seq = 0;
    let buf = '';
    let stderrTail = '';
    let exited = false;

    const failAll = (err: Error) => {
      for (const [, p] of pending) p.reject(err);
      pending.clear();
    };

    const killChild = () => {
      if (exited || proc.exitCode !== null || proc.signalCode !== null) return;
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 250).unref?.();
    };

    const onAbort = () => {
      failAll(new Error('MCP stdio probe aborted'));
      killChild();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-1000);
    });
    proc.on('error', err => failAll(err));
    proc.on('exit', (code, sig) => {
      exited = true;
      failAll(new Error(`MCP server exited before probe completed (code=${code}, signal=${sig}): ${stderrTail}`));
    });
    proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      if (Buffer.byteLength(buf, 'utf8') > maxBuf) {
        failAll(new Error(`MCP stdout buffer exceeded ${maxBuf} bytes`));
        killChild();
        return;
      }
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith('{')) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (typeof msg.id === 'number' && pending.has(msg.id)) {
              const handler = pending.get(msg.id)!;
              pending.delete(msg.id);
              handler.resolve(msg);
            }
          } catch {
            // ignore non-JSON diagnostic lines on stdout
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((res, rej) => {
        if (signal.aborted) {
          rej(new Error('MCP stdio probe aborted'));
          return;
        }
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      const init = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'gbrain-evals-hygiene-probe', version: '1' },
      });
      if (init.error) {
        return { ok: false, ready: false, error: `MCP initialize error: ${JSON.stringify(init.error)}` };
      }
      const initRes = (init.result ?? {}) as Record<string, unknown>;
      const serverInfo = (initRes.serverInfo ?? {}) as Record<string, unknown>;
      const serverVersion = typeof serverInfo.version === 'string' ? serverInfo.version : null;

      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const list = await rpc('tools/list', {});
      if (list.error) {
        return { ok: false, ready: false, server_version: serverVersion, error: `MCP tools/list error: ${JSON.stringify(list.error)}` };
      }
      const listRes = (list.result ?? {}) as Record<string, unknown>;
      const rawTools = Array.isArray(listRes.tools) ? (listRes.tools as Array<Record<string, unknown>>) : [];
      const advertisedTools = rawTools.map(t => String(t.name ?? '')).filter(Boolean);

      let responseText = JSON.stringify({ server_version: serverVersion, tools: advertisedTools });
      if (config.probeToolCall) {
        const call = await rpc('tools/call', {
          name: config.probeToolCall.name,
          arguments: config.probeToolCall.arguments ?? {},
        });
        if (call.error) {
          return {
            ok: false,
            ready: false,
            server_version: serverVersion,
            advertised_tools: advertisedTools,
            error: `MCP tools/call(${config.probeToolCall.name}) error: ${JSON.stringify(call.error)}`,
          };
        }
        const callRes = (call.result ?? {}) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
        const text = (callRes.content ?? []).filter(c => c.type === 'text').map(c => c.text ?? '').join('\n');
        if (callRes.isError) {
          return {
            ok: false,
            ready: false,
            server_version: serverVersion,
            advertised_tools: advertisedTools,
            response_text: text,
            error: `MCP tool ${config.probeToolCall.name} returned isError: ${text.slice(0, 300)}`,
          };
        }
        responseText = text;
      }

      return {
        ok: true,
        ready: true,
        server_version: serverVersion,
        advertised_tools: advertisedTools,
        response_text: responseText,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      killChild();
    }
  };
}

export interface HttpDaemonProbeConfig {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  expectedStatus?: number;
  fetchImpl?: typeof fetch;
}

/** Built-in HTTP/daemon health probe honoring AbortSignal and failing closed on non-2xx or error payloads. */
export function createHttpDaemonProbe(config: HttpDaemonProbeConfig): MemoryProbeFn {
  const fetchFn = config.fetchImpl ?? fetch;
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (!/^https?:\/\//i.test(config.url)) {
      return { ok: false, ready: false, error: `invalid HTTP probe URL: ${config.url}` };
    }
    const resp = await fetchFn(config.url, {
      method: config.method ?? 'GET',
      headers: config.headers,
      body: config.body,
      signal,
    });
    const text = await resp.text();
    const expected = config.expectedStatus;
    const statusOk = expected !== undefined ? resp.status === expected : resp.status >= 200 && resp.status < 300;
    if (!statusOk) {
      return { ok: false, ready: false, response_text: text, error: `HTTP ${resp.status} from ${config.url}` };
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        if (parsed.ok === false || parsed.ready === false || parsed.healthy === false || parsed.error) {
          return {
            ok: false,
            ready: false,
            response_text: text,
            error: typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error ?? parsed),
          };
        }
        const tools = Array.isArray(parsed.tools)
          ? parsed.tools.map(t => (typeof t === 'string' ? t : String((t as Record<string, unknown>)?.name ?? ''))).filter(Boolean)
          : undefined;
        const version = typeof parsed.version === 'string'
          ? parsed.version
          : typeof parsed.server_version === 'string'
            ? parsed.server_version
            : null;
        return { ok: true, ready: true, server_version: version, advertised_tools: tools, response_text: text };
      }
    } catch {
      // Non-JSON 2xx health text (e.g., "ok") is valid unless caller demands sentinel/tools.
    }
    return { ok: true, ready: true, response_text: text };
  };
}

export interface CliHealthProbeConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  parseJson?: boolean;
}

/** Built-in CLI daemon/status probe (direct spawn, no shell interpolation). */
export function createCliHealthProbe(config: CliHealthProbeConfig): MemoryProbeFn {
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (signal.aborted) return { ok: false, ready: false, error: 'CLI health probe aborted before start' };
    return new Promise(resolveProbe => {
      const proc = spawn(config.command, [...(config.args ?? [])], {
        env: config.env ?? process.env,
        cwd: config.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (c: string) => { stdout += c; });
      proc.stderr.on('data', (c: string) => { stderr += c; });

      const onAbort = () => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      proc.on('error', err => {
        signal.removeEventListener('abort', onAbort);
        resolveProbe({ ok: false, ready: false, error: err.message });
      });

      proc.on('close', code => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolveProbe({ ok: false, ready: false, error: 'CLI health probe aborted' });
          return;
        }
        if (code !== 0) {
          resolveProbe({
            ok: false,
            ready: false,
            response_text: stdout,
            error: `CLI probe exited with code ${code}: ${stderr.trim().slice(0, 300)}`,
          });
          return;
        }
        if (config.parseJson) {
          try {
            const parsed = JSON.parse(stdout) as Record<string, unknown>;
            if (parsed.ok === false || parsed.ready === false || parsed.error) {
              resolveProbe({
                ok: false,
                ready: false,
                response_text: stdout,
                error: typeof parsed.error === 'string' ? parsed.error : 'CLI health JSON reported not ready',
              });
              return;
            }
            resolveProbe({
              ok: true,
              ready: true,
              server_version: typeof parsed.version === 'string' ? parsed.version : null,
              response_text: stdout,
            });
            return;
          } catch (err) {
            resolveProbe({
              ok: false,
              ready: false,
              response_text: stdout,
              error: `CLI probe invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
            });
            return;
          }
        }
        resolveProbe({ ok: true, ready: true, response_text: stdout });
      });
    });
  };
}

// ─── Gate 2: CLI-Blocking in No-Gbrain Control Arms (R44) ────────────

export const DEFAULT_BLOCKED_CLI_BINARIES = [
  'gbrain',
  'gbrain-cli',
  'gbrain-mcp',
  'gbrain-daemon',
] as const;

export const DEFAULT_BLOCKED_ENV_VARS = [
  'GBRAIN_BIN',
  'GBRAIN_HOME',
  'GBRAIN_DB',
  'GBRAIN_SOCKET',
  'GBRAIN_IPC_SOCKET',
  'GBRAIN_MCP_URL',
  'GBRAIN_DATA_DIR',
  'GBRAIN_VAULT',
] as const;

export const HONEST_BASELINE_READ_TOOLS = [
  'Read', 'Grep', 'Glob', 'LS', 'Find', 'read_file', 'grep', 'list_dir',
  'find_files', 'search_files', 'view_file',
] as const;

export const HONEST_BASELINE_SHELL_COMMANDS = [
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'cat', 'head', 'tail', 'sed',
  'awk', 'nl', 'bat', 'less', 'more', 'find', 'fd', 'ls', 'tree', 'wc',
  'cut', 'sort', 'uniq', 'tr', 'diff', 'git',
] as const;

const HONEST_BASELINE_SHELL_SET = new Set<string>(HONEST_BASELINE_SHELL_COMMANDS);
const HONEST_BASELINE_TOOL_SET = new Set<string>(HONEST_BASELINE_READ_TOOLS.map(t => t.toLowerCase()));

const GBRAIN_BARE_VERBS = new Set([
  'query', 'search', 'get_page', 'getpage', 'entity', 'recall', 'traverse_graph', 'traversegraph',
  'list_pages', 'listpages', 'get_backlinks', 'getbacklinks', 'context_pack', 'contextpack',
  'synthesize', 'resolve_slugs', 'resolveslugs', 'find_conflicts', 'findconflicts',
  'entity_timeline', 'entitytimeline', 'delta', 'get_recent_salience', 'getrecentsalience',
  'find_anomalies', 'findanomalies', 'get_ingest_log', 'getingestlog',
  'put_page', 'putpage', 'edit_page', 'editpage', 'append_page', 'appendpage',
  'remember', 'capture', 'forget', 'add_timeline_entry', 'addtimelineentry',
  'code_explore', 'code_search', 'code_node', 'code_callers', 'code_callees', 'code_impact',
  'code_files', 'code_status',
]);

const SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'run_command', 'run_shell', 'terminal', 'sh']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const SHELL_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'sudo', 'time', 'xargs', 'timeout']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpm', 'yarn', 'npm']);
const SCRIPT_RUNTIMES = new Set(['bun', 'node', 'tsx', 'ts-node', 'deno']);
const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/;

/** Hidden gbrain database/socket state paths that control arms must not side-channel read. */
const GBRAIN_STATE_PATH_RE = /(?:^|[\s"'=/:])(?:\.gbrain(?:\/|$)|gbrain(?:-ipc)?\.sock(?:$|[\s"'])|gbrain\.(?:sqlite|db)(?:$|[\s"']))/i;

export type ControlArmViolationKind =
  | 'gbrain_cli_invocation'
  | 'gbrain_package_runner'
  | 'gbrain_script_invocation'
  | 'gbrain_state_access'
  | 'gbrain_mcp_tool';

export interface ControlArmAuditOptions {
  blockedBinaries?: readonly string[];
  /** Additional tool names to treat as allowed baseline tools. */
  extraAllowedTools?: readonly string[];
}

export interface CommandAuditResult {
  allowed: boolean;
  reason: string;
  violation_kind: ControlArmViolationKind | null;
  matched_segment: string | null;
  is_honest_baseline: boolean;
}

export interface ToolCallAuditResult {
  allowed: boolean;
  tool_name: string;
  reason: string;
  violation_kind: ControlArmViolationKind | null;
  matched_segment: string | null;
  is_honest_baseline: boolean;
}

function splitTopLevelShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '\'' | '"' | null = null;
  let escape = false;
  let parenDepth = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      if (cur.trim() && !cur.endsWith('$')) {
        segments.push(cur.trim());
        cur = '';
      } else {
        parenDepth++;
        cur += ch;
      }
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth--;
        cur += ch;
      } else {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
      }
      continue;
    }
    if (parenDepth === 0 && (ch === ';' || ch === '|' || ch === '\n')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (ch === '|' && command[i + 1] === '|') i++;
      continue;
    }
    if (parenDepth === 0 && ch === '&' && command[i + 1] === '&') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function extractCommandSubstitutions(command: string): string[] {
  const subs: string[] = [];
  let quote: '\'' | '"' | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote === '\'') {
      if (ch === '\'') quote = null;
      continue;
    }
    if (ch === '\'' && quote === null) {
      quote = '\'';
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQuote: '\'' | '"' | null = null;
      let innerEsc = false;
      for (; j < command.length && depth > 0; j++) {
        const c = command[j]!;
        if (innerEsc) { innerEsc = false; continue; }
        if (c === '\\' && innerQuote !== '\'') { innerEsc = true; continue; }
        if (innerQuote) { if (c === innerQuote) innerQuote = null; continue; }
        if (c === '\'' || c === '"') { innerQuote = c; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth === 0) {
        subs.push(command.slice(i + 2, j - 1));
        i = j - 1;
      }
    } else if (ch === '`') {
      let j = i + 1;
      let innerEsc = false;
      for (; j < command.length; j++) {
        const c = command[j]!;
        if (innerEsc) { innerEsc = false; continue; }
        if (c === '\\') { innerEsc = true; continue; }
        if (c === '`') break;
      }
      if (j < command.length) {
        subs.push(command.slice(i + 1, j));
        i = j;
      }
    }
  }
  return subs;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '\'' | '"' | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const base = tok.slice(tok.lastIndexOf('/') + 1).toLowerCase();
    if (!SHELL_WRAPPERS.has(base)) break;
    idx++;
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const flag = tokens[idx]!;
      idx++;
      if ((base === 'env' || base === 'timeout' || base === 'nice' || base === 'xargs') && /^-[uskncICLS]$/.test(flag)) {
        idx++;
      }
    }
    if (base === 'timeout' && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx]!)) {
      idx++;
    }
  }
  return tokens.slice(idx);
}

function matchesBlockedBinary(token: string, blockedSet: ReadonlySet<string>): boolean {
  const clean = token.trim();
  if (!clean) return false;
  const base = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase();
  return blockedSet.has(base);
}

function isGbrainCliScriptArg(arg: string): boolean {
  const norm = arg.replace(/\\/g, '/').toLowerCase();
  return /(?:^|\/)gbrain(?:\/|$).*(?:cli|serve|mcp|daemon)\.(?:ts|js|mjs|cjs)$/.test(norm)
    || /(?:^|\/)node_modules\/\.bin\/gbrain(?:-[a-z]+)?$/.test(norm);
}

function auditShellCommandRecursive(
  command: string,
  blockedSet: ReadonlySet<string>,
  depth: number,
): CommandAuditResult {
  if (depth > 6) {
    return {
      allowed: false,
      reason: 'command nesting depth exceeded hygiene audit cap',
      violation_kind: 'gbrain_cli_invocation',
      matched_segment: command.slice(0, 120),
      is_honest_baseline: false,
    };
  }

  // First check embedded command substitutions $(...) and `...`
  for (const sub of extractCommandSubstitutions(command)) {
    const subRes = auditShellCommandRecursive(sub, blockedSet, depth + 1);
    if (!subRes.allowed) return subRes;
  }

  let sawHonestBaseline = false;
  const segments = splitTopLevelShellSegments(command);

  for (const seg of segments) {
    // Side-channel access to hidden .gbrain/ DB or IPC socket
    if (GBRAIN_STATE_PATH_RE.test(seg)) {
      return {
        allowed: false,
        reason: 'control arm attempted to access hidden .gbrain state or IPC socket',
        violation_kind: 'gbrain_state_access',
        matched_segment: seg,
        is_honest_baseline: false,
      };
    }

    const rawTokens = tokenizeSegment(seg);
    const tokens = stripLeadingEnvAndWrappers(rawTokens);
    if (tokens.length === 0) continue;

    const head = tokens[0]!;
    const headBase = head.slice(head.lastIndexOf('/') + 1).toLowerCase();

    // Direct binary invocation: gbrain, /usr/local/bin/gbrain, ./gbrain, gbrain-cli, ...
    if (matchesBlockedBinary(head, blockedSet)) {
      return {
        allowed: false,
        reason: `blocked "${headBase}" CLI invocation in no-gbrain control arm`,
        violation_kind: 'gbrain_cli_invocation',
        matched_segment: seg,
        is_honest_baseline: false,
      };
    }

    // Nested shell invocation: sh -c "...", bash -lc "...", eval "..."
    if (SHELL_INTERPRETERS.has(headBase)) {
      const cIdx = tokens.findIndex((t, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(t));
      if (cIdx !== -1 && tokens[cIdx + 1]) {
        const inner = auditShellCommandRecursive(tokens[cIdx + 1]!, blockedSet, depth + 1);
        if (!inner.allowed) return inner;
      }
    }
    if (headBase === 'eval' && tokens.length > 1) {
      const inner = auditShellCommandRecursive(tokens.slice(1).join(' '), blockedSet, depth + 1);
      if (!inner.allowed) return inner;
    }

    // Package runner invocation: npx gbrain, bunx gbrain, pnpm exec/dlx gbrain, yarn gbrain
    if (PACKAGE_RUNNERS.has(headBase)) {
      const target = tokens.slice(1).find(t => !t.startsWith('-') && !['exec', 'dlx', 'run', 'x'].includes(t.toLowerCase()));
      if (target && matchesBlockedBinary(target, blockedSet)) {
        return {
          allowed: false,
          reason: `blocked "${headBase} ${target}" invocation in no-gbrain control arm`,
          violation_kind: 'gbrain_package_runner',
          matched_segment: seg,
          is_honest_baseline: false,
        };
      }
    }

    // Script runtime invocation: bun .../gbrain/src/cli.ts, node .../gbrain/dist/cli.js
    if (SCRIPT_RUNTIMES.has(headBase)) {
      const scriptArgs = tokens.slice(1).filter(t => !t.startsWith('-'));
      const firstNonFlag = scriptArgs[0] ?? '';
      const secondNonFlag = scriptArgs[1] ?? '';
      if (
        isGbrainCliScriptArg(firstNonFlag)
        || (firstNonFlag.toLowerCase() === 'run' && (matchesBlockedBinary(secondNonFlag, blockedSet) || isGbrainCliScriptArg(secondNonFlag)))
        || (firstNonFlag === 'x' && matchesBlockedBinary(secondNonFlag, blockedSet))
      ) {
        return {
          allowed: false,
          reason: `blocked direct gbrain script invocation via "${headBase}" in no-gbrain control arm`,
          violation_kind: 'gbrain_script_invocation',
          matched_segment: seg,
          is_honest_baseline: false,
        };
      }
    }

    if (HONEST_BASELINE_SHELL_SET.has(headBase)) {
      sawHonestBaseline = true;
    }
  }

  return {
    allowed: true,
    reason: sawHonestBaseline
      ? 'honest baseline read/grep shell command allowed'
      : 'shell command contains no blocked gbrain CLI invocation',
    violation_kind: null,
    matched_segment: null,
    is_honest_baseline: sawHonestBaseline,
  };
}

/**
 * Audits a shell command for a no-gbrain control arm.
 * Blocks `gbrain` CLI/package-runner/script/state invocations while explicitly
 * allowing honest `grep`/`rg`/`cat`/`head`/`find` baseline commands (even when
 * their search pattern mentions the literal word "gbrain").
 */
export function auditControlArmCommand(command: string, opts: ControlArmAuditOptions = {}): CommandAuditResult {
  const blocked = new Set((opts.blockedBinaries ?? DEFAULT_BLOCKED_CLI_BINARIES).map(b => b.toLowerCase()));
  return auditShellCommandRecursive(command, blocked, 0);
}

/**
 * Audits a tool call for a no-gbrain control arm.
 * Blocks gbrain MCP/bare tools and gbrain CLI Bash invocations while explicitly
 * allowing `Read`, `Grep`, `Glob`, `LS`, `Find`, `read_file`, `grep`, and safe `Bash`.
 */
export function auditControlArmToolCall(
  toolName: string,
  input: Record<string, unknown> = {},
  opts: ControlArmAuditOptions = {},
): ToolCallAuditResult {
  const { server, verb } = parseToolNamespace(toolName);
  const extraAllowed = new Set((opts.extraAllowedTools ?? []).map(t => t.toLowerCase()));

  if (server !== null && (server === 'gbrain' || server === 'gbrain-io' || server === 'gbrain_io' || server.startsWith('gbrain'))) {
    return {
      allowed: false,
      tool_name: toolName,
      reason: `blocked gbrain MCP tool "${toolName}" in no-gbrain control arm`,
      violation_kind: 'gbrain_mcp_tool',
      matched_segment: toolName,
      is_honest_baseline: false,
    };
  }

  if (!extraAllowed.has(toolName.toLowerCase()) && !extraAllowed.has(verb) && GBRAIN_BARE_VERBS.has(verb)) {
    return {
      allowed: false,
      tool_name: toolName,
      reason: `blocked gbrain retrieval/memory tool "${toolName}" in no-gbrain control arm`,
      violation_kind: 'gbrain_mcp_tool',
      matched_segment: toolName,
      is_honest_baseline: false,
    };
  }

  if (SHELL_TOOLS.has(verb)) {
    const rawCmd = input.command ?? input.cmd ?? input.script;
    const cmd = typeof rawCmd === 'string' ? rawCmd : Array.isArray(rawCmd) ? rawCmd.map(String).join(' ') : '';
    const res = auditControlArmCommand(cmd, opts);
    return {
      allowed: res.allowed,
      tool_name: toolName,
      reason: res.reason,
      violation_kind: res.violation_kind,
      matched_segment: res.matched_segment,
      is_honest_baseline: res.is_honest_baseline,
    };
  }

  if (HONEST_BASELINE_TOOL_SET.has(verb) || extraAllowed.has(verb)) {
    // Check path arguments against direct .gbrain/ state reads while keeping normal files allowed.
    for (const key of ['file_path', 'path', 'pattern', 'glob']) {
      const val = input[key];
      if (typeof val === 'string' && key !== 'pattern' && GBRAIN_STATE_PATH_RE.test(val)) {
        return {
          allowed: false,
          tool_name: toolName,
          reason: `blocked direct .gbrain state read ("${val}") in no-gbrain control arm`,
          violation_kind: 'gbrain_state_access',
          matched_segment: val,
          is_honest_baseline: false,
        };
      }
    }
    return {
      allowed: true,
      tool_name: toolName,
      reason: `honest baseline tool "${toolName}" allowed (R44)`,
      violation_kind: null,
      matched_segment: null,
      is_honest_baseline: true,
    };
  }

  return {
    allowed: true,
    tool_name: toolName,
    reason: `non-gbrain tool "${toolName}" allowed`,
    violation_kind: null,
    matched_segment: null,
    is_honest_baseline: false,
  };
}

/** Fail-closed tool-call guard: throws `EvalHygieneError` when a no-gbrain control arm tries to call gbrain. */
export function assertControlArmToolCallAllowed(
  toolName: string,
  input: Record<string, unknown> = {},
  opts: ControlArmAuditOptions = {},
): ToolCallAuditResult {
  const result = auditControlArmToolCall(toolName, input, opts);
  if (!result.allowed) {
    const code: EvalHygieneErrorCode = result.violation_kind === 'gbrain_mcp_tool'
      ? 'TOOL_BLOCKED_IN_CONTROL_ARM'
      : 'CLI_BLOCKED_IN_CONTROL_ARM';
    throw new EvalHygieneError(code, result.reason, { result });
  }
  return result;
}

export interface BlockedCliAttempt {
  ts: string;
  binary: string;
  cwd: string;
  argv: string[];
}

export interface ControlArmEnvVerification {
  passed: boolean;
  gbrain_blocked: boolean;
  gbrain_exit_code: number | null;
  gbrain_stderr: string;
  baseline_commands_checked: Record<string, { available: boolean; resolved_path: string | null }>;
  reason: string;
}

export interface NoGbrainCliGuard {
  readonly guardDir: string;
  readonly shimDir: string;
  readonly auditLogPath: string;
  readonly preToolUseHookPath: string;
  readonly blockedBinaries: readonly string[];
  buildEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string>;
  verifyGuardActive(env?: Record<string, string>): ControlArmEnvVerification;
  readBlockedAttempts(): BlockedCliAttempt[];
  cleanup(): void;
}

export interface CreateNoGbrainCliGuardOptions {
  rootDir?: string;
  blockedBinaries?: readonly string[];
  stripEnvVars?: readonly string[];
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildShimScript(binary: string, auditLogPath: string): string {
  const awkProgram = [
    String.raw`function jesc(s,    out, i, c) {`,
    String.raw`  out = ""`,
    String.raw`  for (i = 1; i <= length(s); i++) {`,
    String.raw`    c = substr(s, i, 1)`,
    String.raw`    if (c == "\\") out = out "\\\\"`,
    String.raw`    else if (c == "\"") out = out "\\\""`,
    String.raw`    else if (c == "\n") out = out "\\n"`,
    String.raw`    else if (c == "\r") out = out "\\r"`,
    String.raw`    else if (c == "\t") out = out "\\t"`,
    String.raw`    else out = out c`,
    String.raw`  }`,
    String.raw`  return out`,
    String.raw`}`,
    String.raw`BEGIN {`,
    String.raw`  printf "{\"ts\":\"%s\",\"binary\":\"%s\",\"cwd\":\"%s\",\"argv\":[", jesc(ENVIRON["__EH_TS"]), jesc(ENVIRON["__EH_BIN"]), jesc(ENVIRON["__EH_CWD"])`,
    String.raw`  for (i = 1; i < ARGC; i++) {`,
    String.raw`    if (i > 1) printf ","`,
    String.raw`    printf "\"%s\"", jesc(ARGV[i])`,
    String.raw`  }`,
    String.raw`  printf "]}\n"`,
    String.raw`  exit 0`,
    String.raw`}`,
  ].join('\n');

  return [
    '#!/bin/sh',
    '# Eval hygiene no-gbrain control-arm CLI block (R44 / R149)',
    `LOG_FILE=${shellSingleQuote(auditLogPath)}`,
    `BIN_NAME=${shellSingleQuote(binary)}`,
    'TS="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")"',
    'if [ -n "$LOG_FILE" ]; then',
    `  __EH_TS="$TS" __EH_BIN="$BIN_NAME" __EH_CWD="$(pwd)" awk -- ${shellSingleQuote(awkProgram)} "$@" >> "$LOG_FILE" 2>/dev/null || true`,
    'fi',
    "printf '[eval-hygiene] BLOCKED: \"%s\" CLI is disabled in no-gbrain control arms (R44)\\n' \"$BIN_NAME\" >&2",
    'exit 126',
    '',
  ].join('\n');
}

function buildPreToolUseHookScript(hygieneModulePath: string, blockedBinaries: readonly string[]): string {
  return `#!/usr/bin/env bun
import { auditControlArmToolCall } from ${JSON.stringify(hygieneModulePath)};

const raw = await new Response(Bun.stdin.stream()).text();
let payload: Record<string, unknown>;
try {
  payload = JSON.parse(raw) as Record<string, unknown>;
} catch {
  console.error('[eval-hygiene] BLOCKED: malformed PreToolUse JSON payload (fail-closed)');
  process.exit(2);
}

const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
const toolInput = payload.tool_input && typeof payload.tool_input === 'object' && !Array.isArray(payload.tool_input)
  ? (payload.tool_input as Record<string, unknown>)
  : {};

const audit = auditControlArmToolCall(toolName, toolInput, {
  blockedBinaries: ${JSON.stringify([...blockedBinaries])},
});

if (!audit.allowed) {
  console.error(\`[eval-hygiene] BLOCKED: \${audit.reason}\`);
  process.exit(2);
}
process.exit(0);
`;
}

/**
 * Provisions a temporary PATH shim directory + PreToolUse hook + env sanitizer
 * that blocks `gbrain` CLI invocation in no-gbrain control arms while keeping
 * standard `grep`/`rg`/`cat`/`head`/`find` baseline commands intact (R44).
 */
export function createNoGbrainCliGuard(opts: CreateNoGbrainCliGuardOptions = {}): NoGbrainCliGuard {
  const blockedBinaries = [...(opts.blockedBinaries ?? DEFAULT_BLOCKED_CLI_BINARIES)];
  for (const bin of blockedBinaries) {
    if (!SAFE_BINARY_NAME_RE.test(bin) || bin === '.' || bin === '..') {
      throw new EvalHygieneError('INVALID_BINARY_NAME', `Invalid blocked binary name: "${bin}"`, { binary: bin });
    }
  }
  const stripEnvVars = new Set(opts.stripEnvVars ?? DEFAULT_BLOCKED_ENV_VARS);

  const parentDir = opts.rootDir ?? tmpdir();
  mkdirSync(parentDir, { recursive: true });
  const guardDir = mkdtempSync(join(parentDir, 'gbrain-no-cli-guard-'));
  chmodSync(guardDir, 0o700);

  const shimDir = join(guardDir, 'bin');
  mkdirSync(shimDir, { recursive: true, mode: 0o755 });
  const auditLogPath = join(guardDir, 'blocked-invocations.jsonl');
  const preToolUseHookPath = join(guardDir, 'pre-tool-use-block-gbrain.ts');

  for (const bin of blockedBinaries) {
    const shimPath = join(shimDir, bin);
    writeFileSync(shimPath, buildShimScript(bin, auditLogPath), { mode: 0o755 });
    chmodSync(shimPath, 0o755);
  }

  const hygieneModulePath = resolve(import.meta.dir, 'eval-hygiene.ts');
  writeFileSync(preToolUseHookPath, buildPreToolUseHookScript(hygieneModulePath, blockedBinaries), { mode: 0o755 });
  chmodSync(preToolUseHookPath, 0o755);

  const buildEnv = (baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (stripEnvVars.has(k)) continue;
      out[k] = v;
    }
    const existingPath = out.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    const filteredParts = existingPath.split(':').filter(p => p && p !== shimDir);
    out.PATH = [shimDir, ...filteredParts].join(':');
    out.GBRAIN_CLI_DISABLED = '1';
    out.GBRAIN_CONTROL_ARM = '1';
    out.GBRAIN_HYGIENE_LOG = auditLogPath;
    return out;
  };

  const verifyGuardActive = (env?: Record<string, string>): ControlArmEnvVerification => {
    const targetEnv = env ?? buildEnv();
    const gbrainCheck = spawnSync('gbrain', ['--version'], { env: targetEnv, encoding: 'utf8', timeout: 5_000 });
    const gbrainStderr = String(gbrainCheck.stderr ?? '');
    const gbrainBlocked = gbrainCheck.status === 126 && gbrainStderr.includes('[eval-hygiene] BLOCKED:');

    const requiredBaseline = ['grep', 'cat', 'head'];
    const optionalBaseline = ['rg'];
    const checked: Record<string, { available: boolean; resolved_path: string | null }> = {};

    for (const cmd of [...requiredBaseline, ...optionalBaseline]) {
      const which = spawnSync('sh', ['-c', `command -v ${cmd}`], { env: targetEnv, encoding: 'utf8', timeout: 5_000 });
      const resolved = which.status === 0 ? String(which.stdout ?? '').trim() : null;
      const available = Boolean(resolved && !resolved.startsWith(`${shimDir}/`));
      checked[cmd] = { available, resolved_path: resolved };
    }

    const missingRequired = requiredBaseline.filter(cmd => !checked[cmd]?.available);
    const passed = gbrainBlocked && missingRequired.length === 0;
    const reason = !gbrainBlocked
      ? `gbrain CLI was not blocked by shim (status=${gbrainCheck.status})`
      : missingRequired.length > 0
        ? `honest baseline command(s) unavailable under guarded PATH: ${missingRequired.join(', ')}`
        : 'gbrain CLI blocked (exit 126) and honest grep+read baseline commands remain available';

    return {
      passed,
      gbrain_blocked: gbrainBlocked,
      gbrain_exit_code: gbrainCheck.status,
      gbrain_stderr: gbrainStderr.trim(),
      baseline_commands_checked: checked,
      reason,
    };
  };

  const readBlockedAttempts = (): BlockedCliAttempt[] => {
    if (!existsSync(auditLogPath)) return [];
    const lines = readFileSync(auditLogPath, 'utf8').split('\n').filter(l => l.trim().length > 0);
    const out: BlockedCliAttempt[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as BlockedCliAttempt;
        if (parsed && typeof parsed.binary === 'string') out.push(parsed);
      } catch {
        // ignore truncated line
      }
    }
    return out;
  };

  const cleanup = () => {
    rmSync(guardDir, { recursive: true, force: true });
  };

  return {
    guardDir,
    shimDir,
    auditLogPath,
    preToolUseHookPath,
    blockedBinaries,
    buildEnv,
    verifyGuardActive,
    readBlockedAttempts,
    cleanup,
  };
}

export interface ControlArmTranscriptViolation {
  tool_use_id: string;
  tool_name: string;
  turn_index: number;
  parent_tool_use_id: string | null;
  violation_kind: ControlArmViolationKind;
  reason: string;
  matched_segment: string | null;
}

export interface ControlArmTranscriptAudit {
  clean: boolean;
  total_tool_calls: number;
  honest_baseline_calls: number;
  violations: ControlArmTranscriptViolation[];
}

/**
 * Post-hoc contamination audit of a no-gbrain control-arm stream-json transcript
 * (audits both main-agent and subagent tool calls).
 */
export function auditControlArmTranscript(
  rawStreamJson: string,
  opts: ControlArmAuditOptions = {},
): ControlArmTranscriptAudit {
  // Always audit subagent events too: a control arm spawning a subagent that runs gbrain is contamination.
  const parsed = parseStreamJsonTranscript(rawStreamJson, { includeSubagentEvents: true });
  const violations: ControlArmTranscriptViolation[] = [];
  let honestBaselineCalls = 0;

  for (const tu of parsed.tool_uses) {
    const audit = auditControlArmToolCall(tu.name, tu.input, opts);
    if (audit.is_honest_baseline && audit.allowed) honestBaselineCalls++;
    if (!audit.allowed && audit.violation_kind) {
      violations.push({
        tool_use_id: tu.id,
        tool_name: tu.name,
        turn_index: tu.turn_index,
        parent_tool_use_id: tu.parent_tool_use_id,
        violation_kind: audit.violation_kind,
        reason: audit.reason,
        matched_segment: audit.matched_segment,
      });
    }
  }

  return {
    clean: violations.length === 0,
    total_tool_calls: parsed.tool_uses.length,
    honest_baseline_calls: honestBaselineCalls,
    violations,
  };
}

/** Fail-closed transcript audit for no-gbrain control arms. */
export function assertControlArmTranscriptClean(
  rawStreamJson: string,
  opts: ControlArmAuditOptions = {},
): ControlArmTranscriptAudit {
  const audit = auditControlArmTranscript(rawStreamJson, opts);
  if (!audit.clean) {
    throw new EvalHygieneError(
      'CONTROL_ARM_CONTAMINATED',
      `No-gbrain control arm contaminated with ${audit.violations.length} gbrain call(s): ${audit.violations.map(v => `${v.tool_name} (${v.violation_kind})`).join('; ')}`,
      { audit },
    );
  }
  return audit;
}

// ─── Gate 3: Harness Split Enforcement ───────────────────────────────

export const HARNESS_RUN_MODES = ['ab-new-vs-baseline', 'with-vs-without'] as const;
export type HarnessRunMode = (typeof HARNESS_RUN_MODES)[number];

export const VALID_CONTROL_BASELINE_KINDS = ['grep+read', 'file-agent', 'no-memory'] as const;
export type ControlBaselineKind = (typeof VALID_CONTROL_BASELINE_KINDS)[number];

export interface AbNewVsBaselineArm {
  readonly id: string;
  readonly role: 'baseline' | 'treatment';
  readonly gbrain_enabled: true;
  readonly gbrain_ref: string;
  readonly config_label?: string;
  readonly memory_probe_required: true;
  readonly cli_block_enabled?: false;
  readonly model: string;
}

export interface WithGbrainArm {
  readonly id: string;
  readonly role: 'with_gbrain';
  readonly gbrain_enabled: true;
  readonly gbrain_ref: string;
  readonly config_label?: string;
  readonly memory_probe_required: true;
  readonly cli_block_enabled?: false;
  readonly model: string;
}

export interface WithoutGbrainArm {
  readonly id: string;
  readonly role: 'without_gbrain';
  readonly gbrain_enabled: false;
  readonly baseline_kind: ControlBaselineKind;
  readonly memory_probe_required?: false;
  readonly cli_block_enabled: true;
  readonly preserve_grep_read: true;
  readonly model: string;
}

export interface AbNewVsBaselineRunConfig {
  readonly mode: 'ab-new-vs-baseline';
  readonly run_id: string;
  readonly baseline: AbNewVsBaselineArm & { readonly role: 'baseline' };
  readonly treatment: AbNewVsBaselineArm & { readonly role: 'treatment' };
  /** Explicitly opt in to A/A sanity tests when baseline and treatment have identical ref + config_label. */
  readonly allow_identical_arms?: boolean;
}

export interface WithVsWithoutRunConfig {
  readonly mode: 'with-vs-without';
  readonly run_id: string;
  readonly with_gbrain: WithGbrainArm;
  readonly without_gbrain: WithoutGbrainArm;
}

export type HarnessRunConfig = AbNewVsBaselineRunConfig | WithVsWithoutRunConfig;

export type HarnessSplitViolationCode =
  | 'INVALID_CONFIG'
  | 'INVALID_MODE'
  | 'MISSING_RUN_ID'
  | 'MIXED_MODE_ARMS'
  | 'MISSING_ARM'
  | 'INVALID_ARM_ROLE'
  | 'DUPLICATE_ARM_ID'
  | 'GBRAIN_OFF_IN_AB_RUN'
  | 'GBRAIN_ON_IN_CONTROL_ARM'
  | 'GBRAIN_OFF_IN_TREATMENT_ARM'
  | 'MISSING_GBRAIN_REF'
  | 'GBRAIN_ARM_MISSING_MEMORY_PROBE'
  | 'CLI_BLOCK_ON_GBRAIN_ARM'
  | 'CONTROL_ARM_MISSING_CLI_BLOCK'
  | 'CONTROL_ARM_MISSING_GREP_READ'
  | 'CONTROL_ARM_INVALID_BASELINE_KIND'
  | 'CONTROL_ARM_MEMORY_PROBE_ENABLED'
  | 'MISSING_MODEL'
  | 'MODEL_MISMATCH'
  | 'IDENTICAL_AB_ARMS'
  | 'RUN_MODE_MISMATCH';

export interface HarnessSplitViolation {
  code: HarnessSplitViolationCode;
  field: string;
  message: string;
}

export interface HarnessSplitValidationResult {
  valid: boolean;
  mode: HarnessRunMode | null;
  violations: HarnessSplitViolation[];
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateGbrainOnArm(
  arm: Record<string, unknown>,
  field: string,
  expectedRole: 'baseline' | 'treatment' | 'with_gbrain',
  offCode: 'GBRAIN_OFF_IN_AB_RUN' | 'GBRAIN_OFF_IN_TREATMENT_ARM',
  violations: HarnessSplitViolation[],
) {
  if (!nonEmptyString(arm.id)) {
    violations.push({ code: 'INVALID_CONFIG', field: `${field}.id`, message: `${field}.id must be a non-empty string` });
  }
  if (arm.role !== expectedRole) {
    violations.push({
      code: 'INVALID_ARM_ROLE',
      field: `${field}.role`,
      message: `${field}.role must be "${expectedRole}" (got ${JSON.stringify(arm.role)})`,
    });
  }
  if (arm.gbrain_enabled !== true) {
    violations.push({
      code: offCode,
      field: `${field}.gbrain_enabled`,
      message: `${field} must have gbrain_enabled: true`,
    });
  }
  if (!nonEmptyString(arm.gbrain_ref)) {
    violations.push({
      code: 'MISSING_GBRAIN_REF',
      field: `${field}.gbrain_ref`,
      message: `${field}.gbrain_ref must name the pinned gbrain ref/commit`,
    });
  }
  if (arm.memory_probe_required !== true) {
    violations.push({
      code: 'GBRAIN_ARM_MISSING_MEMORY_PROBE',
      field: `${field}.memory_probe_required`,
      message: `${field} requires memory_probe_required: true to prevent cold-start attach bias`,
    });
  }
  if (arm.cli_block_enabled === true) {
    violations.push({
      code: 'CLI_BLOCK_ON_GBRAIN_ARM',
      field: `${field}.cli_block_enabled`,
      message: `${field} is a gbrain-enabled arm and must not enable no-gbrain CLI blocking`,
    });
  }
  if (!nonEmptyString(arm.model)) {
    violations.push({
      code: 'MISSING_MODEL',
      field: `${field}.model`,
      message: `${field}.model must be a non-empty model identifier`,
    });
  }
}

/**
 * Validates that a run configuration strictly obeys either the
 * `ab-new-vs-baseline` (both arms gbrain-on, isolating a retrieval PR) or
 * `with-vs-without` (adoption run with CLI-blocked honest grep+read control)
 * contract, with zero cross-mode leakage.
 */
export function validateHarnessSplit(config: unknown): HarnessSplitValidationResult {
  const violations: HarnessSplitViolation[] = [];
  if (!isPlainRecord(config)) {
    return {
      valid: false,
      mode: null,
      violations: [{ code: 'INVALID_CONFIG', field: '$', message: 'harness run config must be an object' }],
    };
  }

  const mode = config.mode;
  if (mode !== 'ab-new-vs-baseline' && mode !== 'with-vs-without') {
    violations.push({
      code: 'INVALID_MODE',
      field: 'mode',
      message: `mode must be "ab-new-vs-baseline" or "with-vs-without" (got ${JSON.stringify(mode)})`,
    });
    return { valid: false, mode: null, violations };
  }

  if (!nonEmptyString(config.run_id)) {
    violations.push({ code: 'MISSING_RUN_ID', field: 'run_id', message: 'run_id must be a non-empty string' });
  }

  if (mode === 'ab-new-vs-baseline') {
    if ('with_gbrain' in config || 'without_gbrain' in config) {
      violations.push({
        code: 'MIXED_MODE_ARMS',
        field: 'mode',
        message: 'ab-new-vs-baseline runs must not carry with_gbrain/without_gbrain adoption arms',
      });
    }
    if (!isPlainRecord(config.baseline)) {
      violations.push({ code: 'MISSING_ARM', field: 'baseline', message: 'ab-new-vs-baseline requires a baseline arm' });
    } else {
      validateGbrainOnArm(config.baseline, 'baseline', 'baseline', 'GBRAIN_OFF_IN_AB_RUN', violations);
    }
    if (!isPlainRecord(config.treatment)) {
      violations.push({ code: 'MISSING_ARM', field: 'treatment', message: 'ab-new-vs-baseline requires a treatment arm' });
    } else {
      validateGbrainOnArm(config.treatment, 'treatment', 'treatment', 'GBRAIN_OFF_IN_AB_RUN', violations);
    }

    if (isPlainRecord(config.baseline) && isPlainRecord(config.treatment)) {
      if (nonEmptyString(config.baseline.id) && config.baseline.id === config.treatment.id) {
        violations.push({
          code: 'DUPLICATE_ARM_ID',
          field: 'treatment.id',
          message: `baseline and treatment must have distinct arm ids (both "${config.baseline.id}")`,
        });
      }
      if (
        nonEmptyString(config.baseline.model)
        && nonEmptyString(config.treatment.model)
        && config.baseline.model !== config.treatment.model
      ) {
        violations.push({
          code: 'MODEL_MISMATCH',
          field: 'treatment.model',
          message: `ab-new-vs-baseline must hold model constant across arms ("${config.baseline.model}" vs "${config.treatment.model}")`,
        });
      }
      const sameRef = config.baseline.gbrain_ref === config.treatment.gbrain_ref;
      const sameCfg = (config.baseline.config_label ?? '') === (config.treatment.config_label ?? '');
      if (sameRef && sameCfg && config.allow_identical_arms !== true) {
        violations.push({
          code: 'IDENTICAL_AB_ARMS',
          field: 'treatment',
          message: 'baseline and treatment have identical gbrain_ref and config_label (set allow_identical_arms: true only for explicit A/A calibration)',
        });
      }
    }

    return { valid: violations.length === 0, mode, violations };
  }

  // mode === 'with-vs-without'
  if ('baseline' in config || 'treatment' in config) {
    violations.push({
      code: 'MIXED_MODE_ARMS',
      field: 'mode',
      message: 'with-vs-without adoption runs must not carry ab-new-vs-baseline baseline/treatment arms',
    });
  }

  if (!isPlainRecord(config.with_gbrain)) {
    violations.push({ code: 'MISSING_ARM', field: 'with_gbrain', message: 'with-vs-without requires a with_gbrain arm' });
  } else {
    validateGbrainOnArm(config.with_gbrain, 'with_gbrain', 'with_gbrain', 'GBRAIN_OFF_IN_TREATMENT_ARM', violations);
  }

  if (!isPlainRecord(config.without_gbrain)) {
    violations.push({ code: 'MISSING_ARM', field: 'without_gbrain', message: 'with-vs-without requires a without_gbrain control arm' });
  } else {
    const ctrl = config.without_gbrain;
    if (!nonEmptyString(ctrl.id)) {
      violations.push({ code: 'INVALID_CONFIG', field: 'without_gbrain.id', message: 'without_gbrain.id must be a non-empty string' });
    }
    if (ctrl.role !== 'without_gbrain') {
      violations.push({
        code: 'INVALID_ARM_ROLE',
        field: 'without_gbrain.role',
        message: `without_gbrain.role must be "without_gbrain" (got ${JSON.stringify(ctrl.role)})`,
      });
    }
    if (ctrl.gbrain_enabled !== false) {
      violations.push({
        code: 'GBRAIN_ON_IN_CONTROL_ARM',
        field: 'without_gbrain.gbrain_enabled',
        message: 'without_gbrain control arm must have gbrain_enabled: false',
      });
    }
    if (ctrl.cli_block_enabled !== true) {
      violations.push({
        code: 'CONTROL_ARM_MISSING_CLI_BLOCK',
        field: 'without_gbrain.cli_block_enabled',
        message: 'without_gbrain control arm requires cli_block_enabled: true to prevent accidental gbrain CLI bypass',
      });
    }
    if (ctrl.preserve_grep_read !== true) {
      violations.push({
        code: 'CONTROL_ARM_MISSING_GREP_READ',
        field: 'without_gbrain.preserve_grep_read',
        message: 'without_gbrain control arm must explicitly preserve the honest grep+read baseline (preserve_grep_read: true, R44)',
      });
    }
    if (!VALID_CONTROL_BASELINE_KINDS.includes(ctrl.baseline_kind as ControlBaselineKind)) {
      violations.push({
        code: 'CONTROL_ARM_INVALID_BASELINE_KIND',
        field: 'without_gbrain.baseline_kind',
        message: `without_gbrain.baseline_kind must be one of ${VALID_CONTROL_BASELINE_KINDS.join(', ')}`,
      });
    }
    if (ctrl.memory_probe_required === true) {
      violations.push({
        code: 'CONTROL_ARM_MEMORY_PROBE_ENABLED',
        field: 'without_gbrain.memory_probe_required',
        message: 'without_gbrain control arm must not require a gbrain memory probe',
      });
    }
    if (!nonEmptyString(ctrl.model)) {
      violations.push({
        code: 'MISSING_MODEL',
        field: 'without_gbrain.model',
        message: 'without_gbrain.model must be a non-empty model identifier',
      });
    }
  }

  if (isPlainRecord(config.with_gbrain) && isPlainRecord(config.without_gbrain)) {
    if (nonEmptyString(config.with_gbrain.id) && config.with_gbrain.id === config.without_gbrain.id) {
      violations.push({
        code: 'DUPLICATE_ARM_ID',
        field: 'without_gbrain.id',
        message: `with_gbrain and without_gbrain must have distinct arm ids (both "${config.with_gbrain.id}")`,
      });
    }
    if (
      nonEmptyString(config.with_gbrain.model)
      && nonEmptyString(config.without_gbrain.model)
      && config.with_gbrain.model !== config.without_gbrain.model
    ) {
      violations.push({
        code: 'MODEL_MISMATCH',
        field: 'without_gbrain.model',
        message: `with-vs-without must hold model constant across arms ("${config.with_gbrain.model}" vs "${config.without_gbrain.model}")`,
      });
    }
  }

  return { valid: violations.length === 0, mode, violations };
}

/** Fail-closed harness split guard: validates and returns typed `HarnessRunConfig` or throws. */
export function assertHarnessSplit(config: unknown): HarnessRunConfig {
  const result = validateHarnessSplit(config);
  if (!result.valid) {
    throw new EvalHygieneError(
      'HARNESS_SPLIT_VIOLATION',
      `Harness split violation(s): ${result.violations.map(v => `[${v.code}] ${v.field}: ${v.message}`).join('; ')}`,
      { result },
    );
  }
  return config as HarnessRunConfig;
}

export function isAbNewVsBaselineRun(config: HarnessRunConfig): config is AbNewVsBaselineRunConfig {
  return config.mode === 'ab-new-vs-baseline';
}

export function isWithVsWithoutRun(config: HarnessRunConfig): config is WithVsWithoutRunConfig {
  return config.mode === 'with-vs-without';
}

/** Asserts that a validated config matches the exact runner mode expected by a harness entrypoint. */
export function assertRunModeMatch<M extends HarnessRunMode>(
  config: unknown,
  expectedMode: M,
): Extract<HarnessRunConfig, { mode: M }> {
  const validated = assertHarnessSplit(config);
  if (validated.mode !== expectedMode) {
    throw new EvalHygieneError(
      'HARNESS_SPLIT_VIOLATION',
      `Run mode mismatch: harness expects "${expectedMode}" but config declares "${validated.mode}" (keep ab-new-vs-baseline strictly separate from with-vs-without)`,
      { expected_mode: expectedMode, actual_mode: validated.mode, code: 'RUN_MODE_MISMATCH' },
    );
  }
  return validated as Extract<HarnessRunConfig, { mode: M }>;
}

// ─── Combined Pre-Flight Gate & Formatters ───────────────────────────

export interface EvalHygienePreflightOptions {
  config: unknown;
  expectedMode?: HarnessRunMode;
  /** Map of gbrain-enabled arm id -> memory probe options. Required for every gbrain-on arm. */
  memoryProbes: Record<string, MemoryProbeOptions>;
  /** Optional directory for provisioning the no-gbrain CLI guard during with-vs-without runs. */
  cliGuardRootDir?: string;
  /** When true, clean up the temporary CLI guard after verification (default true for preflight checks). */
  cleanupCliGuard?: boolean;
}

export interface EvalHygienePreflightReport {
  schema: typeof EVAL_HYGIENE_SCHEMA;
  passed: boolean;
  run_id: string | null;
  mode: HarnessRunMode | null;
  harness_split: HarnessSplitValidationResult;
  memory_probes: Record<string, MemoryProbeResult>;
  control_arm_cli_guard: ControlArmEnvVerification | null;
  errors: string[];
}

/**
 * Runs all three eval hygiene gates in sequence (harness split -> memory-probe
 * pre-warm on every gbrain-on arm -> CLI-block + grep+read check on control arm).
 * Fails closed: returns `passed: false` with concrete errors if any gate fails.
 */
export async function runEvalHygienePreflight(
  options: EvalHygienePreflightOptions,
): Promise<{ report: EvalHygienePreflightReport; cliGuard: NoGbrainCliGuard | null }> {
  const errors: string[] = [];
  const split = validateHarnessSplit(options.config);
  const memoryProbes: Record<string, MemoryProbeResult> = {};
  let controlGuardVerification: ControlArmEnvVerification | null = null;
  let cliGuard: NoGbrainCliGuard | null = null;

  const runId = isPlainRecord(options.config) && typeof options.config.run_id === 'string'
    ? options.config.run_id
    : null;

  if (!split.valid) {
    for (const v of split.violations) errors.push(`[${v.code}] ${v.field}: ${v.message}`);
    return {
      report: {
        schema: EVAL_HYGIENE_SCHEMA,
        passed: false,
        run_id: runId,
        mode: split.mode,
        harness_split: split,
        memory_probes: memoryProbes,
        control_arm_cli_guard: null,
        errors,
      },
      cliGuard: null,
    };
  }

  const typed = options.config as HarnessRunConfig;
  if (options.expectedMode && typed.mode !== options.expectedMode) {
    errors.push(`[RUN_MODE_MISMATCH] expected "${options.expectedMode}" but got "${typed.mode}"`);
    return {
      report: {
        schema: EVAL_HYGIENE_SCHEMA,
        passed: false,
        run_id: typed.run_id,
        mode: typed.mode,
        harness_split: {
          valid: false,
          mode: typed.mode,
          violations: [{ code: 'RUN_MODE_MISMATCH', field: 'mode', message: `expected "${options.expectedMode}"` }],
        },
        memory_probes: memoryProbes,
        control_arm_cli_guard: null,
        errors,
      },
      cliGuard: null,
    };
  }

  const gbrainArmIds = isAbNewVsBaselineRun(typed)
    ? [typed.baseline.id, typed.treatment.id]
    : [typed.with_gbrain.id];

  for (const armId of gbrainArmIds) {
    const probeOpts = options.memoryProbes[armId];
    if (!probeOpts) {
      const missing: MemoryProbeResult = {
        passed: false,
        warmed: false,
        code: 'INVALID_PROBE_CONFIG',
        reason: `missing memory probe configuration for gbrain-enabled arm "${armId}"`,
        probe_kind: 'custom',
        attempts: 0,
        elapsed_ms: 0,
        server_version: null,
        advertised_tools: [],
        missing_tools: [],
        checked_at: new Date().toISOString(),
      };
      memoryProbes[armId] = missing;
      errors.push(`[INVALID_PROBE_CONFIG] ${missing.reason}`);
      continue;
    }
    const probeRes = await runMemoryProbeGate(probeOpts);
    memoryProbes[armId] = probeRes;
    if (!probeRes.passed) {
      errors.push(`[${probeRes.code}] arm "${armId}": ${probeRes.reason}`);
    }
  }

  if (isWithVsWithoutRun(typed)) {
    cliGuard = createNoGbrainCliGuard({ rootDir: options.cliGuardRootDir });
    try {
      controlGuardVerification = cliGuard.verifyGuardActive();
      if (!controlGuardVerification.passed) {
        errors.push(`[CLI_BLOCKED_IN_CONTROL_ARM] ${controlGuardVerification.reason}`);
      }
    } finally {
      if (options.cleanupCliGuard ?? true) {
        cliGuard.cleanup();
        cliGuard = null;
      }
    }
  }

  return {
    report: {
      schema: EVAL_HYGIENE_SCHEMA,
      passed: errors.length === 0,
      run_id: typed.run_id,
      mode: typed.mode,
      harness_split: split,
      memory_probes: memoryProbes,
      control_arm_cli_guard: controlGuardVerification,
      errors,
    },
    cliGuard,
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export function formatEvalHygieneJson(report: EvalHygienePreflightReport): string {
  return `${JSON.stringify(canonicalize(report), null, 2)}\n`;
}

export function formatEvalHygieneMarkdown(report: EvalHygienePreflightReport): string {
  const lines = [
    `### Eval Hygiene Pre-Flight (${report.run_id ?? 'unknown'}) — ${report.passed ? 'PASS' : 'FAIL'}`,
    '',
    '| Gate | Status | Detail |',
    '|---|---|---|',
    `| Harness Split | ${report.harness_split.valid ? 'PASS' : 'FAIL'} | mode: \`${report.mode ?? 'invalid'}\`${report.harness_split.violations.length ? ` (${report.harness_split.violations.map(v => v.code).join(', ')})` : ''} |`,
  ];

  for (const [armId, probe] of Object.entries(report.memory_probes).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(
      `| Memory Probe (${armId}) | ${probe.passed ? 'PASS' : 'FAIL'} | ${probe.code}: ${probe.reason} |`,
    );
  }

  if (report.control_arm_cli_guard) {
    lines.push(
      `| No-Gbrain CLI Block (R44) | ${report.control_arm_cli_guard.passed ? 'PASS' : 'FAIL'} | ${report.control_arm_cli_guard.reason} |`,
    );
  } else if (report.mode === 'ab-new-vs-baseline') {
    lines.push('| No-Gbrain CLI Block (R44) | N/A | both arms gbrain-on (`ab-new-vs-baseline`) |');
  }

  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

function argVal(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (sub === 'check-split') {
    const cfgPath = argVal(argv, '--config');
    if (!cfgPath || !existsSync(cfgPath)) {
      console.error('usage: bun eval/runner/eval-hygiene.ts check-split --config <run-config.json> [--expected-mode ab-new-vs-baseline|with-vs-without]');
      process.exit(2);
    }
    const expected = argVal(argv, '--expected-mode') as HarnessRunMode | undefined;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const res = validateHarnessSplit(raw);
    const modeMismatch = Boolean(expected && res.valid && res.mode !== expected);
    const ok = res.valid && !modeMismatch;
    process.stdout.write(`${JSON.stringify({ ok, ...res, expected_mode: expected ?? null }, null, 2)}\n`);
    process.exit(ok ? 0 : 1);
  } else if (sub === 'audit-control-transcript') {
    const inputPath = argVal(argv, '--input');
    if (!inputPath || !existsSync(inputPath)) {
      console.error('usage: bun eval/runner/eval-hygiene.ts audit-control-transcript --input <transcript.jsonl>');
      process.exit(2);
    }
    const audit = auditControlArmTranscript(readFileSync(inputPath, 'utf8'));
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
    process.exit(audit.clean ? 0 : 1);
  } else {
    console.error('usage: bun eval/runner/eval-hygiene.ts <check-split|audit-control-transcript> ...');
    process.exit(2);
  }
}

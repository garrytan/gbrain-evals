/**
 * Transparent loopback HTTP metering proxy for Voyage AI (/v1/embeddings and /v1/rerank)
 * bound strictly to 127.0.0.1 and enforced by the shared SQLite AtomicFailClosedLease.
 *
 * Guarantees:
 *   - Rejects unknown paths (non-/embeddings, non-/rerank) and unpriced models fail-closed.
 *   - Reserves worst-case call cost inside SQLite BEFORE forwarding any request to api.voyageai.com.
 *   - Returns HTTP 402 fail-closed with ZERO upstream dispatch if headroom is insufficient.
 *   - Settles to exact provider-reported `usage.total_tokens` upon HTTP 200.
 *   - Charges worst-case fail-closed via `chargeReservation()` on any post-dispatch failure or timeout.
 *   - Never alters, filters, or injects vectors or rerank scores (pure passthrough metering).
 *   - Supports an offline mock upstream handler strictly for keyless `--selftest`.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AtomicFailClosedLease } from '../learn-scale/ledger.ts';
import { LeaseRefusedError } from '../learn-scale/ledger.ts';
import { VOYAGE_UNIT_USD_PER_MTOK } from './types.ts';

export type SupportedVoyageEndpoint = '/embeddings' | '/rerank';

export interface VoyageMeterEntry {
  callId: string;
  atUtc: string;
  tag: string;
  endpoint: SupportedVoyageEndpoint | 'other';
  model: string;
  itemCount: number;
  estimatedWorstCaseTokens: number;
  actualTokens: number;
  actualUsd: number;
  reservedUsd: number;
  httpStatus: number;
  latencyMs: number;
  refusedByLease: boolean;
  error: string | null;
}

export interface VoyageProxySummary {
  totalCalls: number;
  embedCalls: number;
  rerankCalls: number;
  refusedCalls: number;
  failedCalls: number;
  embedTokens: number;
  rerankTokens: number;
  totalTokens: number;
  embedUsd: number;
  rerankUsd: number;
  totalUsd: number;
  byTag: Record<string, { calls: number; embedTokens: number; rerankTokens: number; usd: number }>;
}

export type VoyageUpstreamFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface VoyageMeteringProxyOptions {
  lease: AtomicFailClosedLease;
  voyageEnvVar?: string;
  testBearer?: string;
  upstreamBaseUrl?: string;
  logPath?: string;
  retryMarginMultiplier?: number;
  upstreamTimeoutMs?: number;
  /** Offline mock fetcher used strictly by keyless --selftest (never set in live runs). */
  mockUpstream?: VoyageUpstreamFetcher;
}

const KNOWN_EMBED_RATES: Readonly<Record<string, number>> = {
  'voyage-4': VOYAGE_UNIT_USD_PER_MTOK['voyage-4'],
};

const KNOWN_RERANK_RATES: Readonly<Record<string, number>> = {
  'rerank-2.5': VOYAGE_UNIT_USD_PER_MTOK['rerank-2.5'],
};

function estimateVoyageRequestTokens(endpoint: SupportedVoyageEndpoint, body: Record<string, unknown>): {
  itemCount: number;
  estTokens: number;
  ratePerMTok: number;
  model: string;
} | null {
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (endpoint === '/embeddings') {
    if (!Object.hasOwn(KNOWN_EMBED_RATES, model)) return null;
    const ratePerMTok = KNOWN_EMBED_RATES[model]!;
    const input = body.input;
    const arr = Array.isArray(input) ? input : typeof input === 'string' ? [input] : [];
    let chars = 0;
    for (const item of arr) chars += typeof item === 'string' ? item.length : JSON.stringify(item).length;
    const estTokens = Math.max(64, Math.ceil(chars / 2));
    return { itemCount: arr.length, estTokens, ratePerMTok, model };
  }
  if (!Object.hasOwn(KNOWN_RERANK_RATES, model)) return null;
  const ratePerMTok = KNOWN_RERANK_RATES[model]!;
  const q = typeof body.query === 'string' ? body.query : '';
  const docs = Array.isArray(body.documents) ? body.documents : [];
  let chars = q.length * Math.max(1, docs.length);
  for (const d of docs) chars += typeof d === 'string' ? d.length : JSON.stringify(d).length;
  const estTokens = Math.max(128, Math.ceil(chars / 2));
  return { itemCount: docs.length, estTokens, ratePerMTok, model };
}

export class VoyageMeteringProxy {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private currentTag = 'untagged';
  private callSeq = 0;
  private readonly entries: VoyageMeterEntry[] = [];
  private readonly lease: AtomicFailClosedLease;
  private readonly voyageEnvVar: string;
  private readonly testBearer: string;
  private readonly upstreamBaseUrl: string;
  private readonly logPath: string | null;
  private readonly retryMargin: number;
  private readonly upstreamTimeoutMs: number;
  private readonly upstreamFetch: VoyageUpstreamFetcher;

  constructor(opts: VoyageMeteringProxyOptions) {
    this.lease = opts.lease;
    this.voyageEnvVar = opts.voyageEnvVar ?? 'VOYAGE_API_KEY';
    this.testBearer = opts.testBearer ?? '';
    this.upstreamBaseUrl = (opts.upstreamBaseUrl ?? 'https://api.voyageai.com/v1').replace(/\/+$/, '');
    this.logPath = opts.logPath ?? null;
    this.retryMargin = opts.retryMarginMultiplier ?? 1.4;
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs ?? 60_000;
    this.upstreamFetch = opts.mockUpstream ?? ((url, init) => fetch(url, init));
    if (this.logPath) {
      mkdirSync(dirname(this.logPath), { recursive: true });
    }
  }

  get baseUrl(): string {
    if (!this.server) throw new Error('VoyageMeteringProxy not started');
    return `http://127.0.0.1:${this.server.port}/v1`;
  }

  setTag(tag: string): void {
    this.currentTag = tag;
  }

  start(): string {
    if (this.server) return this.baseUrl;
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 120,
      fetch: async (req) => this.handleRequest(req),
    });
    return this.baseUrl;
  }

  stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  private recordEntry(entry: VoyageMeterEntry): void {
    this.entries.push(entry);
    if (this.logPath) {
      appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf8');
    }
  }

  getEntries(): readonly VoyageMeterEntry[] {
    return this.entries;
  }

  getTagUsage(tag: string): { calls: number; embedTokens: number; rerankTokens: number; usd: number } {
    let calls = 0;
    let embedTokens = 0;
    let rerankTokens = 0;
    let usd = 0;
    for (const e of this.entries) {
      if (e.tag !== tag) continue;
      calls += 1;
      if (e.endpoint === '/embeddings') embedTokens += e.actualTokens;
      if (e.endpoint === '/rerank') rerankTokens += e.actualTokens;
      usd += e.actualUsd;
    }
    return { calls, embedTokens, rerankTokens, usd: Number(usd.toFixed(8)) };
  }

  getSummary(): VoyageProxySummary {
    let embedCalls = 0;
    let rerankCalls = 0;
    let refusedCalls = 0;
    let failedCalls = 0;
    let embedTokens = 0;
    let rerankTokens = 0;
    let embedUsd = 0;
    let rerankUsd = 0;
    let otherUsd = 0;
    const byTag: Record<string, { calls: number; embedTokens: number; rerankTokens: number; usd: number }> = {};

    for (const e of this.entries) {
      if (e.refusedByLease) refusedCalls += 1;
      else if (e.httpStatus < 200 || e.httpStatus >= 300) failedCalls += 1;
      if (e.endpoint === '/embeddings') {
        embedCalls += 1;
        embedTokens += e.actualTokens;
        embedUsd += e.actualUsd;
      } else if (e.endpoint === '/rerank') {
        rerankCalls += 1;
        rerankTokens += e.actualTokens;
        rerankUsd += e.actualUsd;
      } else {
        otherUsd += e.actualUsd;
      }
      const b = byTag[e.tag] ?? { calls: 0, embedTokens: 0, rerankTokens: 0, usd: 0 };
      b.calls += 1;
      if (e.endpoint === '/embeddings') b.embedTokens += e.actualTokens;
      if (e.endpoint === '/rerank') b.rerankTokens += e.actualTokens;
      b.usd = Number((b.usd + e.actualUsd).toFixed(8));
      byTag[e.tag] = b;
    }
    return {
      totalCalls: this.entries.length,
      embedCalls,
      rerankCalls,
      refusedCalls,
      failedCalls,
      embedTokens,
      rerankTokens,
      totalTokens: embedTokens + rerankTokens,
      embedUsd: Number(embedUsd.toFixed(8)),
      rerankUsd: Number(rerankUsd.toFixed(8)),
      totalUsd: Number((embedUsd + rerankUsd + otherUsd).toFixed(8)),
      byTag,
    };
  }

  private async handleRequest(req: Request): Promise<Response> {
    const started = performance.now();
    const url = new URL(req.url);
    const subpath = url.pathname.replace(/^\/v1/, '');
    if (subpath !== '/embeddings' && subpath !== '/rerank') {
      return new Response(JSON.stringify({ detail: `Unsupported Voyage proxy endpoint: ${subpath}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const endpoint: SupportedVoyageEndpoint = subpath;
    const tag = this.currentTag;
    const callId = `voyage-${++this.callSeq}-${Date.now()}`;

    const rawBody = await req.text();
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(rawBody);
    } catch {
      return new Response(JSON.stringify({ detail: 'invalid JSON body' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return new Response(JSON.stringify({ detail: 'JSON body must be an object' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    const parsedBody = parsedRaw as Record<string, unknown>;

    const estimate = estimateVoyageRequestTokens(endpoint, parsedBody);
    if (!estimate) {
      return new Response(
        JSON.stringify({ detail: `Unsupported or unpriced Voyage model for ${endpoint}: ${String(parsedBody.model ?? '')}` }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    const { itemCount, estTokens, ratePerMTok, model } = estimate;
    const estBaseUsd = Number(((estTokens / 1_000_000) * ratePerMTok).toFixed(8));

    let reservationId: string;
    let reservedUsd: number;
    try {
      const res = this.lease.reserveFixedOverhead({
        callId,
        label: `voyage:${endpoint}:${model}`,
        baseUsd: estBaseUsd,
        retryMarginMultiplier: this.retryMargin,
        cellKey: tag,
      });
      reservationId = res.reservationId;
      reservedUsd = res.reservedWorstCaseUsd;
    } catch (err) {
      const msg = err instanceof LeaseRefusedError ? err.message : String(err);
      this.recordEntry({
        callId,
        atUtc: new Date().toISOString(),
        tag,
        endpoint,
        model,
        itemCount,
        estimatedWorstCaseTokens: estTokens,
        actualTokens: 0,
        actualUsd: 0,
        reservedUsd: 0,
        httpStatus: 402,
        latencyMs: Number((performance.now() - started).toFixed(2)),
        refusedByLease: true,
        error: msg,
      });
      return new Response(JSON.stringify({ detail: `Spend lease refused: ${msg}` }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      });
    }

    const authHeader = this.testBearer
      ? `Bearer ${this.testBearer}`
      : process.env[this.voyageEnvVar]
        ? `Bearer ${process.env[this.voyageEnvVar]}`
        : (req.headers.get('authorization') ?? '');
    const targetUrl = `${this.upstreamBaseUrl}${subpath}${url.search}`;

    let upstreamResp: Response | null = null;
    let respText = '';
    let upstreamErr: unknown = null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.upstreamTimeoutMs);
    try {
      upstreamResp = await this.upstreamFetch(targetUrl, {
        method: req.method,
        headers: {
          'content-type': 'application/json',
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: rawBody,
        signal: ac.signal,
      });
      respText = await upstreamResp.text();
    } catch (err) {
      upstreamErr = err;
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Number((performance.now() - started).toFixed(2));

    if (upstreamErr !== null || !upstreamResp) {
      this.lease.chargeReservation(reservationId);
      const errMsg = upstreamErr instanceof Error ? upstreamErr.message : String(upstreamErr);
      this.recordEntry({
        callId,
        atUtc: new Date().toISOString(),
        tag,
        endpoint,
        model,
        itemCount,
        estimatedWorstCaseTokens: estTokens,
        actualTokens: 0,
        actualUsd: reservedUsd,
        reservedUsd,
        httpStatus: 502,
        latencyMs,
        refusedByLease: false,
        error: errMsg,
      });
      return new Response(JSON.stringify({ detail: `Voyage upstream error: ${errMsg}` }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (!upstreamResp.ok) {
      this.lease.chargeReservation(reservationId);
      this.recordEntry({
        callId,
        atUtc: new Date().toISOString(),
        tag,
        endpoint,
        model,
        itemCount,
        estimatedWorstCaseTokens: estTokens,
        actualTokens: 0,
        actualUsd: reservedUsd,
        reservedUsd,
        httpStatus: upstreamResp.status,
        latencyMs,
        refusedByLease: false,
        error: `HTTP ${upstreamResp.status}: ${respText.slice(0, 200)}`,
      });
      return new Response(respText, {
        status: upstreamResp.status,
        headers: { 'content-type': upstreamResp.headers.get('content-type') ?? 'application/json' },
      });
    }

    let totalTokens: number | null = null;
    let parseErr: string | null = null;
    try {
      const respObj = JSON.parse(respText) as { usage?: { total_tokens?: number } };
      if (typeof respObj?.usage?.total_tokens === 'number' && Number.isFinite(respObj.usage.total_tokens) && respObj.usage.total_tokens > 0) {
        totalTokens = respObj.usage.total_tokens;
      } else {
        parseErr = 'MISSING_USAGE';
      }
    } catch {
      parseErr = 'MALFORMED_USAGE_JSON';
    }

    if (totalTokens === null) {
      // Fail closed per AtomicFailClosedLease: never substitute pre-call estimates as verified provider billing.
      this.lease.chargeReservation(reservationId);
      this.recordEntry({
        callId,
        atUtc: new Date().toISOString(),
        tag,
        endpoint,
        model,
        itemCount,
        estimatedWorstCaseTokens: estTokens,
        actualTokens: 0,
        actualUsd: reservedUsd,
        reservedUsd,
        httpStatus: upstreamResp.status,
        latencyMs,
        refusedByLease: false,
        error: parseErr ?? 'MISSING_USAGE',
      });
      return new Response(respText, {
        status: upstreamResp.status,
        headers: { 'content-type': upstreamResp.headers.get('content-type') ?? 'application/json' },
      });
    }

    const actualUsd = Number(((totalTokens / 1_000_000) * ratePerMTok).toFixed(8));
    this.lease.settle(reservationId, actualUsd);

    this.recordEntry({
      callId,
      atUtc: new Date().toISOString(),
      tag,
      endpoint,
      model,
      itemCount,
      estimatedWorstCaseTokens: estTokens,
      actualTokens: totalTokens,
      actualUsd,
      reservedUsd,
      httpStatus: upstreamResp.status,
      latencyMs,
      refusedByLease: false,
      error: null,
    });

    return new Response(respText, {
      status: upstreamResp.status,
      headers: { 'content-type': upstreamResp.headers.get('content-type') ?? 'application/json' },
    });
  }
}

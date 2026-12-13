/**
 * Where reader and judge replies are cached. A reply is reused only by a later run whose provider calls go to the
 * same upstream, so a stand-in reply from a keyless fake, a stub or a proxy can never answer a paid run as cached.
 * The shared root is GBRAIN_EVALS_QA_CACHE or ~/.cache/gbrain-evals/qa-cache, split into one folder per upstream:
 * keyless/ for a keyless rehearsal, paid/ for calls that go to the providers' real hosts, and upstream-<hash>/ for any
 * other upstream a base-URL variable names (the hash covers every variable and its value).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { COMPAT_PROVIDERS, JUDGE_PROVIDERS } from '../providers/openai-compatible.ts';

/** Every variable that redirects a chat call away from its provider's real host. */
export const CHAT_UPSTREAM_ENV: readonly string[] = [...new Set(['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL',
  ...[...Object.values(COMPAT_PROVIDERS), ...Object.values(JUDGE_PROVIDERS)].map(p => p.base_url_env)])].sort();

/** The upstream folder name: keyless when SHOOTOUT_KEYLESS_UPSTREAM is set, paid when no chat base URL is overridden, else upstream-<hash>. */
export function chatUpstream(env: Record<string, string | undefined>): string {
  if (env.SHOOTOUT_KEYLESS_UPSTREAM?.trim()) return 'keyless';
  const overridden = CHAT_UPSTREAM_ENV.filter(k => env[k]).map(k => [k, env[k]!.replace(/\/+$/, '')]);
  if (!overridden.length) return 'paid';
  return `upstream-${createHash('sha256').update(JSON.stringify(overridden)).digest('hex').slice(0, 16)}`;
}

/** The shared cache folder for one upstream (`keyless`, `paid` or a chatUpstream name). */
export const qaCacheRoot = (env: Record<string, string | undefined>, upstream: string): string =>
  join(env.GBRAIN_EVALS_QA_CACHE ?? join(homedir(), '.cache', 'gbrain-evals', 'qa-cache'), upstream);

/** The cache folder for a runner that reads its upstream from its environment when it builds its chat client. */
export const runnerQaCacheRoot = (env: Record<string, string | undefined> = process.env): string => qaCacheRoot(env, chatUpstream(env));

/** Every variable that redirects a memory-qa provider call (chat, embeddings, rerank or facts) away from its real host. */
export const RUNNER_UPSTREAM_ENV: readonly string[] = [...new Set([
  ...CHAT_UPSTREAM_ENV,
  'VOYAGE_BASE_URL',
  'GOOGLE_GENERATIVE_AI_BASE_URL',
  'GEMINI_BASE_URL',
  'OPENROUTER_BASE_URL',
])].sort();

/**
 * Direct (non-proxied) upstream identity bound into memory-qa resume config hashes:
 * - 'paid' when no provider base URL is overridden and SHOOTOUT_KEYLESS_UPSTREAM is unset;
 * - 'keyless-env-only' when SHOOTOUT_KEYLESS_UPSTREAM is set without any base URL override;
 * - 'keyless-upstream-<hash>' or 'upstream-<hash>' when any provider base URL is overridden.
 */
export function directUpstreamIdentity(env: Record<string, string | undefined> = process.env): string {
  const overridden = RUNNER_UPSTREAM_ENV
    .filter(k => env[k]?.trim())
    .map(k => [k, env[k]!.trim().replace(/\/+$/, '')]);
  const keylessEnv = Boolean(env.SHOOTOUT_KEYLESS_UPSTREAM?.trim());
  if (!overridden.length) return keylessEnv ? 'keyless-env-only' : 'paid';
  const digest = createHash('sha256').update(JSON.stringify(overridden)).digest('hex').slice(0, 16);
  return keylessEnv ? `keyless-upstream-${digest}` : `upstream-${digest}`;
}

/**
 * Verified upstream identity for a memory-qa runner: probes GET <proxy>/__proxy/status (with one retry on transient
 * failure) when --provider-proxy is used, distinguishing 'proxy:paid', 'proxy:keyless', 'proxy:custom-<sha>' (verified
 * upstream_sha256), and 'proxy:unverified' (unreachable/404/incomplete status, which never authorizes a resume).
 * Falls back to directUpstreamIdentity(env) when no proxy is configured.
 */
export async function resolveRunnerUpstream(
  providerProxy: string | null,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  const explicit = providerProxy?.trim().replace(/\/+$/, '') || null;
  const envProxy = env.SHOOTOUT_PROXY?.trim().replace(/\/+$/, '') || null;
  const routedViaEnvProxy = !explicit && !!envProxy && RUNNER_UPSTREAM_ENV.some(k => {
    const v = env[k]?.trim();
    return !!v && (v === envProxy || v.startsWith(`${envProxy}/`));
  });
  const base = explicit ?? (routedViaEnvProxy ? envProxy : null);
  if (!base) return directUpstreamIdentity(env);
  const extraOverrides = !explicit && routedViaEnvProxy
    ? RUNNER_UPSTREAM_ENV
        .filter(k => { const v = env[k]?.trim(); return !!v && v !== envProxy && !v.startsWith(`${envProxy}/`); })
        .map(k => [k, env[k]!.trim().replace(/\/+$/, '')])
    : [];
  const extraSuffix = extraOverrides.length
    ? `+ext-${createHash('sha256').update(JSON.stringify(extraOverrides)).digest('hex').slice(0, 16)}`
    : '';
  let status: { keyless?: unknown; paid?: unknown; upstream_sha256?: unknown } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(`${base}/__proxy/status`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const parsed = await res.json();
        if (parsed && typeof parsed === 'object') {
          status = parsed as { keyless?: unknown; paid?: unknown; upstream_sha256?: unknown };
          break;
        }
      }
    } catch {
      status = null;
    }
    if (attempt === 0) await new Promise(r => setTimeout(r, 150));
  }
  if (status?.keyless === true && status?.paid === true) {
    throw new Error(`metering proxy ${base} reported contradictory upstream status (both keyless and paid)`);
  }
  if (status?.paid === true && status?.keyless === false) return `proxy:paid${extraSuffix}`;
  if (status?.keyless === true && status?.paid === false) return `proxy:keyless${extraSuffix}`;
  if (typeof status?.upstream_sha256 === 'string' && /^[0-9a-f]{16}$/.test(status.upstream_sha256)) {
    return `proxy:custom-${status.upstream_sha256}${extraSuffix}`;
  }
  return 'proxy:unverified';
}

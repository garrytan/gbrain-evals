/**
 * Whether the model a provider says it ran is the model we asked for.
 *
 * Providers answer an alias such as `claude-haiku-5-5` with the snapshot that served it, and a proxy or gateway in
 * front of a provider can route a request to a different model without failing it. A judge verdict from another model
 * is not evidence for the judge a run names, so judge paths call `assertServedModel` on every reply and the run fails
 * on a mismatch (Cat 29's pairwise judge, qa-v2's judgeResponse and judgeAnswer).
 *
 * A served id matches a requested one when, after dropping the requested `provider:` prefix and a served `models/`
 * prefix (Google's native form), it is:
 *   - the same id;
 *   - the requested alias plus a dated snapshot suffix (`-20261015`, `-2026-10-15`) or a version suffix (`-v1`,
 *     `-v1:0`, `@20261015`); `-latest` and `-preview` are other builds and do not match; or
 *   - listed for the requested id in SERVED_MODEL_ALIASES (for example Particle answers `particle-1` as
 *     `particle-ai/particle-1`).
 * A missing served id never matches. A request for a snapshot matches only that snapshot.
 *
 * This module does not touch embeddings: embedding cache keys stay (model, input_type, text hash).
 */
import { COMPAT_PROVIDERS, JUDGE_PROVIDERS } from './openai-compatible.ts';

/**
 * Requested model id (no provider prefix) to the other ids a provider is known to report for it. Built from the
 * provider tables' `response_model` wherever it differs from `request_id`, plus any listed by hand below.
 */
export const SERVED_MODEL_ALIASES: Readonly<Record<string, readonly string[]>> = (() => {
  const out: Record<string, string[]> = {};
  for (const table of [COMPAT_PROVIDERS, JUDGE_PROVIDERS]) {
    for (const provider of Object.values(table)) {
      for (const row of Object.values(provider.models)) {
        if (row.response_model !== row.request_id) (out[row.request_id] ??= []).includes(row.response_model) || out[row.request_id]!.push(row.response_model);
      }
    }
  }
  return out;
})();

/** The `provider:` prefixes runners put on model ids (a Bedrock-style `...-v1:0` keeps its colon). */
const PROVIDER_PREFIX = /^(?:anthropic|openai|gemini|google|particle|voyage|openrouter|ollama):/;

const SNAPSHOT_SUFFIX = /^(?:-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|v\d[\w.:]*)|@\S+)$/;

/** `provider:model` or a bare id to the bare id a provider sees. */
export function requestedModelId(requested: string): string {
  return requested.trim().toLowerCase().replace(PROVIDER_PREFIX, '');
}

export function servedModelMatches(requested: string, served: string | null | undefined): boolean {
  if (typeof served !== 'string' || served.trim() === '') return false;
  const want = requestedModelId(requested);
  const got = served.trim().toLowerCase().replace(/^models\//, '');
  if (got === want) return true;
  if ((SERVED_MODEL_ALIASES[want] ?? []).some(a => a.toLowerCase() === got)) return true;
  return got.startsWith(want) && SNAPSHOT_SUFFIX.test(got.slice(want.length));
}

/** A reply that a provider says another model (or no named model) produced: the run's result is not evidence for the requested model. */
export class ServedModelMismatch extends Error {
  constructor(readonly role: string, readonly requested: string, readonly served: string | null) {
    super(`${role} model mismatch: requested ${requested}, served ${served ?? '(none reported)'}; a reply from another model is not evidence for ${requested}`);
    this.name = 'ServedModelMismatch';
  }
}

/** Throws ServedModelMismatch unless `served` matches `requested` (see servedModelMatches). */
export function assertServedModel(role: string, requested: string, served: string | null | undefined): void {
  if (!servedModelMatches(requested, served)) throw new ServedModelMismatch(role, requested, typeof served === 'string' && served !== '' ? served : null);
}

#!/usr/bin/env bun
/**
 * Model freshness and price check, run by hand before a paid run (needs provider keys; not in CI).
 *
 *   bun scripts/model-freshness.ts [--models a,b,c]
 *   bun scripts/model-freshness.ts --new     (the nightly check: names new models and always exits 0)
 *
 * `--new` reads OpenAI's, Anthropic's and Google's lists and prints one line for each model that is newer than what we
 * use and not in our list, whatever its name (`newModels`). A list it can't read gets a note, and the others still count.
 *
 * Reads OpenAI's, Anthropic's and Particle's model lists (free metadata endpoints), finds the newest model of each
 * family the eval rules name (Opus, Sonnet and GPT for counted runs; Fable, which runs only in smoke tests; Particle),
 * and compares them with the models a run will call (default: the newest-models list, eval/runner/frontier-models.json). Prints a fix
 * command for every problem. The rules are CLAUDE.md's "Choose models".
 *
 * Particle lists each model once per service tier: the default tier, and a `flex` tier at half the price. Its own
 * models carry the `particle-ai/` namespace, which is stripped (`particle-ai/particle-1` is `particle:particle-1`);
 * models it serves for other labs keep their namespace and belong to no family here. Prices are checked against the
 * default tier. Without PARTICLE_API_KEY, Particle's list is skipped with a printed reason. The key goes only where
 * compatSend would send it: a Particle API host the budget ledger prices, or loopback (a metering proxy, the fake). Any
 * other PARTICLE_BASE_URL host gets no request, and the read fails. The JSON output records
 * each called Particle model's listing (`created` and a hash of its description), for run manifests.
 *
 * Exit 0: every called model is priced and allowed, and no newer counted-family model exists.
 * Exit 0 with warnings: a newer Opus, Sonnet, GPT or Particle model exists (never a reason to change a frozen arm),
 * particle-1's listing changed since it was recorded, Particle's list was skipped, the run calls Fable (smoke tests
 * only) or gpt-4.1-mini (only as the bridge to earlier BEAM runs).
 * Exit 1: a called model has no price in this repository's ledger or in gbrain's table, is gpt-5.4-mini, or is a
 * Particle model missing from Particle's default-tier list, listed there with no price this script can read, or priced
 * in the ledger differently from it (blocks the run).
 * Exit 2: OpenAI's or Anthropic's model list could not be read, or Particle's when the run calls a Particle model
 * (for a run that calls none, a failed Particle read is a skip with its reason).
 */
import { createHash } from 'node:crypto';
import { chatPrice } from '../eval/runner/budget-ledger.ts';
import { NEWEST, NEWEST_ID } from '../eval/runner/frontier-models.ts';
import { assertMetered, compatBaseUrl, compatRequest } from '../eval/runner/providers/openai-compatible.ts';

/** What a new run calls: the newest-models list without Haiku and Fable, which no counted run needs. */
export const ROUND_MODELS: string[] = [NEWEST_ID.opus, NEWEST_ID.sonnet, NEWEST_ID.gpt, NEWEST_ID.gemini, NEWEST_ID.geminiJudge, NEWEST_ID.particle];

/** USD per 1M tokens. */
export interface ListedPrice { input: number; cache_read: number | null; output: number }
export interface ListedModel {
  provider: 'openai' | 'anthropic' | 'gemini' | 'particle';
  id: string;
  created: number;
  /** Particle only: `default` or the listed tier (`flex`). */
  service_tier?: string;
  price?: ListedPrice;
  /** Particle only: SHA-256 of the listing's description. */
  description_sha256?: string;
}
export type Family = 'opus' | 'sonnet' | 'fable' | 'gpt' | 'gemini' | 'particle';

/** particle-1's default-tier listing as read on 2026-10-31 (GET /v1/models); a change warns that Particle may have changed the model behind the id. */
export const PARTICLE_LISTINGS: Record<string, { created: number; description_sha256: string; checked: string }> = {
  'particle-1': { created: 1793108609, description_sha256: '4b56656e41f583facf22d733501c50562e019ee86ed652f46dbe8303d113ae75', checked: '2026-10-31' },
};

/** Family and version of a model id, or null for ids the rules don't name (mini, luna, dated snapshots, tools, other labs' models served by Particle). */
export function classify(m: ListedModel): { family: Family; version: number[] } | null {
  if (m.provider === 'anthropic') {
    const hit = /^claude-(opus|sonnet|fable)-(\d+)(?:-(\d{1,2}))?$/.exec(m.id);
    return hit ? { family: hit[1] as Family, version: [Number(hit[2]), Number(hit[3] ?? 0)] } : null;
  }
  if (m.provider === 'gemini') {
    const hit = /^gemini-(\d+)(?:\.(\d+))?-neon$/.exec(m.id);
    return hit ? { family: 'gemini', version: [Number(hit[1]), Number(hit[2] ?? 0)] } : null;
  }
  if (m.provider === 'particle') {
    const hit = /^particle-(\d+)(?:\.(\d+))?$/.exec(m.id);
    return hit ? { family: 'particle', version: [Number(hit[1]), Number(hit[2] ?? 0)] } : null;
  }
  const hit = /^gpt-(\d+)(?:\.(\d+))?-(sol|astra)$/.exec(m.id) ?? /^gpt-(\d+)(?:\.(\d+))?$/.exec(m.id);
  return hit ? { family: 'gpt', version: [Number(hit[1]), Number(hit[2] ?? 0)] } : null;
}

const cmp = (a: number[], b: number[]) => (a[0]! - b[0]!) || (a[1]! - b[1]!);

/** Newest id per family by version, then by provider creation time. */
export function newestByFamily(models: ListedModel[]): Record<Family, string | null> {
  const best: Record<Family, { id: string; version: number[]; created: number } | null> = { opus: null, sonnet: null, fable: null, gpt: null, gemini: null, particle: null };
  for (const m of models) {
    const c = classify(m);
    if (!c) continue;
    const cur = best[c.family];
    if (!cur || cmp(c.version, cur.version) > 0 || (cmp(c.version, cur.version) === 0 && m.created > cur.created)) best[c.family] = { id: m.id, version: c.version, created: m.created };
  }
  return { opus: best.opus?.id ?? null, sonnet: best.sonnet?.id ?? null, fable: best.fable?.id ?? null, gpt: best.gpt?.id ?? null, gemini: best.gemini?.id ?? null, particle: best.particle?.id ?? null };
}

/** Names of small tiers and of models that aren't general text models, which never fill a seat in our list. */
const OTHER_KIND = /(^|-)(mini|nano|luna|terra|flash|lite|healthcare|live|realtime|audio|tts|transcribe|translate|whisper|image|embedding|moderation|search-api|robotics|computer-use|deep-research|lyria|genie|gemma|veo|imagen|antigravity|aqa|latest)(-|$)/;
/** Google models we have seen and don't use. Google's list carries no dates, so a name that isn't here counts as new. Add one here to stop its line. */
const SEEN_NOT_USED = ['gemini-4-argon', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-helium', 'gemini-decision-1', 'gemini-decision-2'];

/**
 * Listed models that are newer than what we use and not in our list, as provider-prefixed ids. A model of a family we
 * know (`claude-opus-5-7`, `gpt-6.3-vega`) is compared by version; a gpt or gemini at our own version under another name
 * counts as newer, because that is how a new top model has arrived before. A Claude family we don't know always counts,
 * and any other name counts unless the provider dates it before the model we use.
 */
export function newModels(listed: ListedModel[], ours: readonly string[] = Object.values(NEWEST)): string[] {
  const version = (id: string) => {
    const hit = /^(claude-[a-z]+|gpt|gemini)-(\d+)(?:[.-](\d{1,2})(?!\d))?/.exec(id);
    return hit ? { family: hit[1]!, version: [Number(hit[2]), Number(hit[3] ?? 0)] } : null;
  };
  const isNew = (m: ListedModel, id: string) => {
    if (m.provider === 'particle' || ours.includes(id) || SEEN_NOT_USED.includes(id) || OTHER_KIND.test(id)) return false;
    const v = version(id);
    const used = ours.map(version).filter(o => o && o.family === v?.family).map(o => o!.version);
    if (v && used.length) return used.every(u => cmp(v.version, u) >= 0);
    if (m.provider === 'anthropic') return true;
    const usedDates = listed.filter(x => x.provider === m.provider && ours.includes(x.id)).map(x => x.created);
    return !m.created || !usedDates.length || m.created >= Math.max(...usedDates);
  };
  return [...new Set(listed.flatMap(m => {
    const id = m.id.replace(/-(\d{4}-\d{2}-\d{2}|\d{8})$/, '');
    return isNew(m, id) ? [`${m.provider}:${id}`] : [];
  }))];
}

/** The `--new` report as Markdown list lines: a line per new model, a note per list that couldn't be read. */
export async function newModelLines(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const lists: Array<[string, () => Promise<ListedModel[]>]> = [
    ['OpenAI', () => listOpenAIModels(env, fetchImpl)],
    ['Anthropic', () => listAnthropicModels(env, fetchImpl)],
    ['Google', async () => { const g = await listGeminiModels(env, fetchImpl); if ('skipped' in g) throw new Error(g.skipped); return g.models; }],
  ];
  const lines: string[] = [];
  const read: string[] = [];
  for (const [name, list] of lists) {
    try {
      const models = await list();
      if (!models.length) throw new Error('the list came back empty');
      read.push(name);
      for (const id of newModels(models)) lines.push(`- **${id}** is newer than what we use and not in our list.`);
    } catch (e) { lines.push(`- Note: ${name}'s model list could not be read (${(e as Error).message}).`); }
  }
  if (read.length && !lines.some(l => l.startsWith('- **'))) lines.unshift(`- No new models from ${read.join(', ')}.`);
  return lines;
}

/** Gemini's /v1beta/openai/models answer as listed models, stripping any leading `models/` namespace. */
export function geminiListing(json: unknown): ListedModel[] {
  return ((json as { data?: Array<Record<string, any>> })?.data ?? []).map(m => ({
    provider: 'gemini' as const,
    id: String(m.id).replace(/^models\//, ''),
    created: typeof m.created === 'number' && Number.isFinite(m.created) ? m.created : 0,
  }));
}

/** Particle's /v1/models answer as listed models: one per id and service tier, Particle's own ids without `particle-ai/`, prices per 1M tokens. */
export function particleListing(json: unknown): ListedModel[] {
  const perMillion = (pricing: unknown, type: string) => {
    const usd = Number((Array.isArray(pricing) ? pricing : []).find((p: { type?: string }) => p?.type === type)?.cost_usd);
    return Number.isFinite(usd) ? Math.round(usd * 1e12) / 1e6 : null;
  };
  return ((json as { data?: Array<Record<string, any>> })?.data ?? []).map(m => {
    const text = (m.input_modalities ?? []).find((x: { type?: string }) => x?.type === 'text');
    const out = (m.output_modalities ?? []).find((x: { type?: string }) => x?.type === 'text');
    const [input, cacheRead, output] = [perMillion(text?.pricing, 'prompt'), perMillion(text?.pricing, 'cached_prompt'), perMillion(out?.pricing, 'completion')];
    return {
      provider: 'particle' as const, id: String(m.id).replace(/^particle-ai\//, ''), created: Number(m.created), service_tier: typeof m.service_tier === 'string' ? m.service_tier : 'default',
      ...(input !== null && output !== null ? { price: { input, cache_read: cacheRead, output } } : {}),
      ...(typeof m.description === 'string' ? { description_sha256: createHash('sha256').update(m.description).digest('hex') } : {}),
    };
  });
}

/** A called Particle model's default-tier listing identity, for a run manifest; null when Particle does not list it. */
export function particleListingIdentity(listed: ListedModel[], id: string): { created: number; description_sha256: string | null } | null {
  const row = listed.find(m => m.provider === 'particle' && m.id === id && m.service_tier === 'default');
  return row ? { created: row.created, description_sha256: row.description_sha256 ?? null } : null;
}

export interface FreshnessReport { warnings: string[]; blocking: string[] }
export interface AssessOptions {
  /** Why Particle's list was not read (no key); its models' listing and price checks are skipped. */
  particleSkipped?: string | null;
  /** Why Gemini's list was not read (no key); its models' listing checks are skipped. */
  geminiSkipped?: string | null;
  /** The ledger's price of a called model, compared with Particle's default-tier list price. */
  ledgerPrice?: (id: string) => { input: number; output: number; cache_read?: number } | undefined;
}

export function assess(called: string[], listed: ListedModel[], priced: (id: string) => boolean, options: AssessOptions = {}): FreshnessReport {
  const warnings: string[] = [];
  const blocking: string[] = [];
  const newest = newestByFamily(listed);
  const calledIds = new Set(called.map(c => c.split(':').pop()!));
  for (const [family, id] of Object.entries(newest)) {
    if (family === 'fable') continue;
    if (id && !calledIds.has(id)) warnings.push(`newer ${family} model listed: ${id} (not in this run's models; add it at the next preregistration, never to a frozen arm)`);
  }
  const money = (p: { input: number; output: number; cache_read?: number | null }) => `$${p.input} input, $${p.cache_read ?? '-'} cached, $${p.output} output per 1M`;
  for (const c of called) {
    const id = c.split(':').pop()!;
    if (id === 'gpt-5.4-mini') blocking.push(`${c} is never run (CLAUDE.md "Choose models"): drop it from the run`);
    if (/^claude-fable-/.test(id)) warnings.push(`${c} is Fable: smoke tests only, never paid counted cells, practice rounds or held-out runs (the newest Opus is the top counted Anthropic model)`);
    if (id === 'gpt-4.1-mini') warnings.push(`${c} runs only as the single bridge to an earlier eval's results (earlier BEAM runs); drop it if another model already links the two runs`);
    if (!priced(c)) blocking.push(`${c} has no price: register it in CHAT_PRICE_OVERRIDES in eval/runner/budget-ledger.ts (and pass --price-input/--price-output to harnesses that read gbrain's table), with the provider's pricing page as the source`);
    if (c.startsWith('gemini:')) {
      if (options.geminiSkipped) { warnings.push(`${c}: Gemini's model list was not read (${options.geminiSkipped}), so its listing was not checked`); continue; }
      const row = listed.find(m => m.provider === 'gemini' && m.id === id);
      if (!row) blocking.push(`${c} is not in Gemini's model list: check the id at ai.google.dev/gemini-api/docs/models before calling it`);
      continue;
    }
    if (!c.startsWith('particle:')) continue;
    if (options.particleSkipped) { warnings.push(`${c}: Particle's model list was not read (${options.particleSkipped}), so its listing and list price were not checked`); continue; }
    const row = listed.find(m => m.provider === 'particle' && m.id === id && m.service_tier === 'default');
    if (!row) { warnings.push(`${c} is not in Particle's model list at the default tier, so its listing and list price were not checked; its price comes from the budget ledger. Particle can answer for a model it doesn't list, so check the id at docs.particle.ai/models if a call fails`); continue; }
    const ledger = options.ledgerPrice?.(c);
    if (!row.price) blocking.push(`${c}: Particle lists its default tier with no price this script can read, so the ledger price was not checked; compare docs.particle.ai/models with particleListing's pricing fields`);
    else if (ledger && (ledger.input !== row.price.input || ledger.output !== row.price.output || (ledger.cache_read ?? null) !== row.price.cache_read)) {
      blocking.push(`${c} is priced in the ledger at ${money(ledger)}, but Particle lists its default tier at ${money(row.price)}: correct CHAT_PRICE_OVERRIDES in eval/runner/budget-ledger.ts with the date checked`);
    }
    const seen = PARTICLE_LISTINGS[id];
    if (seen && (seen.created !== row.created || seen.description_sha256 !== row.description_sha256)) {
      warnings.push(`${c}'s listing changed since ${seen.checked} (created ${seen.created} -> ${row.created}, description ${seen.description_sha256.slice(0, 12)} -> ${row.description_sha256?.slice(0, 12) ?? 'none'}): Particle may have changed the model behind the id; run scripts/particle-canary.ts before a counted run and record the new listing in PARTICLE_LISTINGS`);
    }
  }
  return { warnings, blocking };
}

/**
 * Particle's list, or why it was skipped (no key). The base URL follows PARTICLE_BASE_URL like every particle request.
 * Before the request it applies compatSend's host check (`assertMetered`, on the chat request the same base URL gets),
 * so the bearer key never goes to a host that is neither a Particle API host the ledger prices nor loopback.
 * A failed read throws when the run calls a Particle model (`required`, the default); otherwise it is a skip with its
 * reason, so a run that calls no Particle model does not depend on Particle being up.
 */
export async function listParticleModels(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, opts: { required?: boolean } = {}): Promise<{ models: ListedModel[] } | { skipped: string }> {
  if (!env.PARTICLE_API_KEY) return { skipped: 'PARTICLE_API_KEY is not set' };
  try {
    const base = compatBaseUrl('particle', env);
    const chat = compatRequest('particle:particle-1', [], {}, env);
    try { assertMetered(chat); }
    catch (e) { throw new Error(`Particle model list: PARTICLE_API_KEY is not sent to ${new URL(base).hostname}, because compatSend's host check refuses it: ${(e as Error).message}`); }
    const res = await fetchImpl(`${base}/models`, { headers: { authorization: `Bearer ${env.PARTICLE_API_KEY}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Particle model list: HTTP ${res.status}`);
    return { models: particleListing(await res.json()) };
  } catch (e) {
    if (opts.required ?? true) throw e;
    return { skipped: `${(e as Error).message}; no Particle model is in this run` };
  }
}

/**
 * Gemini's OpenAI-compatible model list, or why it was skipped (no key). Follows GEMINI_OPENAI_BASE_URL and applies
 * compatSend's host check (`assertMetered`) so GEMINI_API_KEY never goes to an unpriced or cleartext remote host.
 */
export async function listGeminiModels(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, opts: { required?: boolean } = {}): Promise<{ models: ListedModel[] } | { skipped: string }> {
  if (!env.GEMINI_API_KEY) return { skipped: 'GEMINI_API_KEY is not set' };
  try {
    const base = compatBaseUrl('gemini', env);
    const chat = compatRequest('gemini:gemini-4-neon', [], {}, env);
    try { assertMetered(chat); }
    catch (e) { throw new Error(`Gemini model list: GEMINI_API_KEY is not sent to ${new URL(base).hostname}, because compatSend's host check refuses it: ${(e as Error).message}`); }
    const res = await fetchImpl(`${base}/models`, { headers: { authorization: `Bearer ${env.GEMINI_API_KEY}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Gemini model list: HTTP ${res.status}`);
    return { models: geminiListing(await res.json()) };
  } catch (e) {
    if (opts.required ?? true) throw e;
    return { skipped: `${(e as Error).message}; no Gemini model is in this run` };
  }
}

async function listOpenAIModels(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Promise<ListedModel[]> {
  const res = await fetchImpl('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${env.OPENAI_API_KEY ?? ''}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`OpenAI model list: HTTP ${res.status}`);
  return ((await res.json()) as { data: Array<{ id: string; created: number }> }).data.map(m => ({ provider: 'openai', id: m.id, created: m.created }));
}

async function listAnthropicModels(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Promise<ListedModel[]> {
  const res = await fetchImpl('https://api.anthropic.com/v1/models?limit=1000', { headers: { 'x-api-key': env.ANTHROPIC_API_KEY ?? '', 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Anthropic model list: HTTP ${res.status}`);
  return ((await res.json()) as { data: Array<{ id: string; created_at: string }> }).data.map(m => ({ provider: 'anthropic', id: m.id, created: Date.parse(m.created_at) / 1000 }));
}

if (import.meta.main) {
  if (process.argv.includes('--new')) {
    console.log((await newModelLines()).join('\n'));
    process.exit(0);
  }
  const flag = process.argv.indexOf('--models');
  const called = flag > 0 ? process.argv[flag + 1]!.split(',') : ROUND_MODELS;
  let listed: ListedModel[];
  let particle: Awaited<ReturnType<typeof listParticleModels>>;
  let gemini: Awaited<ReturnType<typeof listGeminiModels>>;
  try {
    listed = [...await listOpenAIModels(), ...await listAnthropicModels()];
    particle = await listParticleModels(process.env, fetch, { required: called.some(c => c.startsWith('particle:')) });
    gemini = await listGeminiModels(process.env, fetch, { required: called.some(c => c.startsWith('gemini:')) });
  } catch (e) {
    console.error(`model-freshness: ${(e as Error).message}; check the provider key and retry`);
    process.exit(2);
  }
  if ('skipped' in particle) console.log(`skip: Particle's model list (${particle.skipped})`);
  else listed.push(...particle.models);
  if ('skipped' in gemini) console.log(`skip: Gemini's model list (${gemini.skipped})`);
  else listed.push(...gemini.models);
  const priced = (id: string) => chatPrice(id) !== undefined;
  const report = assess(called, listed, priced, {
    particleSkipped: 'skipped' in particle ? particle.skipped : null,
    geminiSkipped: 'skipped' in gemini ? gemini.skipped : null,
    ledgerPrice: chatPrice,
  });
  for (const w of report.warnings) console.log(`warning: ${w}`);
  for (const b of report.blocking) console.error(`blocking: ${b}`);
  const listings = Object.fromEntries(called.filter(c => c.startsWith('particle:')).map(c => [c, particleListingIdentity(listed, c.slice('particle:'.length))]));
  console.log(JSON.stringify({ newest: newestByFamily(listed), called, particle_listings: listings, ...report }, null, 2));
  process.exit(report.blocking.length ? 1 : 0);
}

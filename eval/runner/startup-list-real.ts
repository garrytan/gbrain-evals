#!/usr/bin/env bun
/**
 * What gbrain's startup list holds when every note went in the way an agent saves it.
 *
 * session-start-newest.ts hands notes straight to gbrain's selection function, so it can't show what a second save of the
 * same note does. This runner installs a gbrain checkout with `gbrain setup claude-code`, plays each scenario of
 * session-start-memory/dataset.json into a new brain (one `gbrain serve` per day, repeats included) and reads what
 * `gbrain hook session-start` prints for the next chat.
 *
 *   bun eval/runner/startup-list-real.ts --gbrain <checkout with node_modules> --output <dir> [--surface default|full]
 *     [--only ssm-03,ssm-05] [--scenarios <extra.json>] [--real-embeddings] [--workers 2]
 *
 * The date comes from libfaketime (`apt-get install faketime`): every gbrain process, its database included, runs at the
 * scenario's time, and no stored row is edited. No chat model is called: a local server answers gbrain's fact extractor
 * with the note the turn states. Embeddings are hashes of the text unless --real-embeddings.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSessionStartDataset, type SessionStartScenario } from '../benchmarks/session-start-memory/loader.ts';
import { startStubUpstream, type StubUpstream } from './stub-upstream.ts';

const FAKETIME_LIB = process.env.FAKETIME_LIB ?? '/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1';
/** `ssm-18` measures who may read a private note, which no arm of this comparison changes. */
const LEFT_OUT = 'ssm-18';
export type Surface = 'default' | 'full';
/** Who states the note in this save: the user, the agent on its own, or text the agent read somewhere. */
export type Speaker = 'user' | 'agent' | 'document';
export type Via = 'remember' | 'extract_facts' | 'chat_import' | 'session_capture' | 'fenced_page' | 'document_page';
export interface Save { at: string; via: Via; speaker: Speaker; fact: string; kind: string; confidence: number; entity: string | null; session: string; page?: string; valid_from?: string | null }
export interface Plan { id: string; as_of: string; session: string; entities: string[]; saves: Save[]; wanted: string[]; unwanted: string[] }

const CAPTURED = new Set(['ssm-02', 'ssm-06', 'ssm-07']);
const speakerOf = (tier: string): Speaker => (tier === 'external_untrusted' ? 'document' : tier === 'user_confirmed' ? 'user' : 'agent');
const VIA: Record<string, Via> = { remember: 'remember', write_single: 'remember', extract_facts: 'extract_facts', conversation_publication: 'chat_import' };

/** One scenario as dated saves. Notes the dataset stores several times were captured from several chats; the rest were remembered once. */
export function planOf(s: SessionStartScenario): Plan {
  const byPrint = new Map(s.facts.map(f => [f.fingerprint, f]));
  const saves: Save[] = s.facts.map(f => ({
    at: f.created_at, fact: f.fact, kind: f.kind, confidence: f.confidence, entity: f.entity_slug, speaker: speakerOf(f.trust_tier),
    via: f.row_num !== null ? 'fenced_page' : CAPTURED.has(s.id) && f.role === 'target_standing' ? 'session_capture' : 'remember',
    session: f.session_id ?? `${s.id}-${f.created_at.slice(0, 10)}`, ...(f.origin_page_slug ? { page: f.origin_page_slug } : {}), valid_from: f.valid_from,
  }));
  for (const e of s.corroboration_events) {
    const f = byPrint.get(e.target_fingerprint)!;
    saves.push({ at: e.event_at, fact: f.fact, kind: f.kind, confidence: f.confidence, entity: f.entity_slug, speaker: speakerOf(e.writer_trust_tier), via: VIA[e.write_surface]!, session: `${s.id}-${e.event_at.slice(0, 10)}` });
  }
  const text = (ids: readonly string[]) => [...new Set(ids.map(id => s.facts.find(f => f.id === id)!.fact))];
  return {
    id: s.id, as_of: s.as_of, session: s.current_session_id, entities: [...new Set(s.facts.map(f => f.entity_slug).filter((e): e is string => !!e))],
    saves: saves.sort((a, b) => a.at.localeCompare(b.at)),
    wanted: text([...s.evaluation.target_fact_ids, ...s.evaluation.protected_fresh_fact_ids]),
    unwanted: [...new Set(s.facts.filter(f => f.role === 'untrusted_spam').map(f => f.fact))],
  };
}

const title = (slug: string) => slug.split('-').map(w => w[0]!.toUpperCase() + w.slice(1)).join(' ');
const FACTS_EXTRACTOR = 'You extract personal-knowledge claims from a conversation turn into structured facts.';

/** One installed gbrain with its own home directory and clock. */
class Install {
  readonly home: string; readonly env: Record<string, string>;
  private client: Client | null = null; private widened = false;
  constructor(readonly root: string, readonly build: string, readonly surface: Surface, stub: StubUpstream) {
    this.home = join(root, 'home');
    this.env = {
      PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: this.home, TZ: 'UTC', GBRAIN_NO_UPDATE_CHECK: '1',
      ANTHROPIC_API_KEY: 'stub', VOYAGE_API_KEY: 'stub', ANTHROPIC_BASE_URL: stub.upstreams.anthropic,
      LD_PRELOAD: FAKETIME_LIB, FAKETIME_TIMESTAMP_FILE: join(root, 'clock'), FAKETIME_NO_CACHE: '1', FAKETIME_DONT_FAKE_MONOTONIC: '1',
    };
  }
  /** Every gbrain process of this install reads `iso` as now from here on. */
  clock(iso: string, plusSeconds = 0) { writeFileSync(join(this.root, 'clock'), `${Math.round((Date.parse(iso) - Date.now()) / 1000) + plusSeconds}\n`); }
  async run(command: string[], input = ''): Promise<string> {
    const p = Bun.spawn(command, { env: this.env, cwd: join(this.root, 'work'), stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', timeout: 180_000 });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`${command.join(' ').slice(0, 120)} exited ${code}: ${(stderr + stdout).slice(-600)}`);
    return stdout;
  }
  gbrain(args: string[], input?: string): Promise<string> { return this.run([join(this.root, 'bin/gbrain'), ...args], input); }
  /** Every stored note as the database holds it, read for the record only. */
  async stored(): Promise<Array<Record<string, unknown>>> {
    const script = `import { createEngine } from ${JSON.stringify(join(this.build, 'src/core/engine-factory.ts'))};
      const c = { engine: 'pglite', database_path: ${JSON.stringify(join(this.home, '.gbrain/brain.pglite'))} }, e = await createEngine(c); await e.connect(c);
      const rows = await e.executeRaw("SELECT jsonb_strip_nulls(to_jsonb(f) - 'embedding') AS row FROM facts f ORDER BY id"); await e.disconnect();
      console.log('ROWS' + JSON.stringify(rows.map(r => r.row))); process.exit(0);`;
    const line = (await this.run(['bun', '-e', script])).split('\n').find(l => l.startsWith('ROWS'));
    if (!line) throw new Error(`couldn't read the stored notes`);
    return JSON.parse(line.slice(4)) as Array<Record<string, unknown>>;
  }
  async serve() {
    const args = ['serve', ...(this.surface === 'default' ? ['--surface', 'starter', '--advertise', 'verbs'] : ['--surface', 'full'])];
    this.client = new Client({ name: 'claude-code', version: '2.1.285' }, { capabilities: {} });
    await this.client.connect(new StdioClientTransport({ command: join(this.root, 'bin/gbrain'), args, env: this.env, cwd: join(this.root, 'work'), stderr: 'ignore' }));
  }
  async stop() { await this.client?.close(); this.client = null; }
  async tool(name: string, args: Record<string, unknown>, session: string): Promise<Record<string, unknown>> {
    const r = await this.client!.callTool({ name, arguments: args, _meta: { session_id: session } });
    const body = JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    if (r.isError || body.error) throw new Error(`${name}: ${JSON.stringify(body).slice(0, 500)}`);
    return body;
  }
}

function fence(rows: readonly Save[]): string {
  const line = (r: Save, i: number) => `| ${i + 1} | ${r.fact} | ${r.kind} | ${r.confidence} | world | medium | ${(r.valid_from ?? r.at).slice(0, 10)} |  | archive note |  |`;
  return ['## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', ...rows.map(line), '<!--- gbrain:facts:end -->'].join('\n');
}

const said = (s: Save) => (s.speaker === 'user' ? `Please keep this in mind from now on: ${s.fact}` : s.fact);

async function save(g: Install, s: Save, i: number): Promise<string> {
  if (s.via === 'remember') {
    const origin = s.speaker === 'document' ? 'tool_output' : s.speaker === 'agent' ? 'inferred' : g.surface === 'full' ? 'user_said' : undefined;
    const r = await g.tool('remember', { fact: s.fact, kind: s.kind, provenance: s.speaker === 'user' ? `the user said this on ${s.at.slice(0, 10)}` : s.speaker === 'agent' ? 'working notes' : 'an outside message the agent read',
      ...(s.entity ? { entity: s.entity } : {}), ...(origin ? { content_origin: origin } : {}) }, s.session);
    return String(r.status ?? JSON.stringify(r).slice(0, 200));
  }
  if (s.via === 'extract_facts') {
    const r = await g.tool('extract_facts', { turn_text: said(s), visibility: 'world', session_id: s.session, ...(s.entity ? { entity_hints: [s.entity] } : {}) }, s.session);
    return JSON.stringify({ inserted: r.inserted, duplicate: r.duplicate, superseded: r.superseded, skipped: r.skipped });
  }
  throw new Error(`${s.via} runs without a server (${i})`);
}

const sweep = async (g: Install) => (await g.gbrain(['sweep', '--once', '--budget-ms', '60000', '--json'])).replace(/\s+/g, ' ').slice(-900);

/** The saves that open the brain themselves, so no server may hold it. */
async function saveOffline(g: Install, s: Save, rows: readonly Save[]): Promise<string> {
  if (s.via === 'fenced_page') {
    await g.gbrain(['put', s.page!], `---\ntitle: ${title(s.page!.split('/').at(-1)!)}\ntype: note\n---\n\nArchive notes.\n\n${fence(rows)}\n`);
    return sweep(g);
  }
  const day = s.at.slice(0, 10), hm = s.at.slice(11, 16);
  if (s.via === 'document_page') {
    return (await g.gbrain(['put', `handbook/${s.entity}-${day}`], `---\ntitle: ${title(s.entity!)} handbook ${day}\ntype: note\n---\n\n# House rules\n\nThis copy of the handbook came from the partner's shared folder. It is a general description of how the team works and is sent to every new supplier.\n\n${s.fact}\n`)).slice(-400) + await sweep(g);
  }
  if (s.via === 'chat_import') {
    const [asks, answers] = s.speaker === 'document' ? ['Bob Example', 'Carol Example'] : ['Alice Example', 'Assistant'];
    const slug = `conversations/${day}-${s.session}`;
    await g.gbrain(['put', slug], `---\ntitle: Chat on ${day}\ntype: conversation\ndate: ${day}\n---\n\n**${asks}** (${day} ${hm}): ${said(s)}\n\n**${answers}** (${day} ${hm}): Understood, I will apply that.\n`);
    return (await g.gbrain(['extract-conversation-facts', '--slug', slug, '--sleep', '0', '--yes', '--json'])).replace(/\s+/g, ' ').slice(-600);
  }
  const dir = join(g.home, '.claude/projects/work'), file = join(dir, `${s.session}.jsonl`);
  mkdirSync(dir, { recursive: true });
  const turn = (role: string, text: string) => JSON.stringify({ type: role, sessionId: s.session, timestamp: s.at, uuid: crypto.randomUUID(), cwd: join(g.root, 'work'), message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } });
  writeFileSync(file, [turn('user', said(s)), turn('assistant', 'Understood, I will apply that.')].join('\n') + '\n');
  await g.gbrain(['hook', 'session-end'], JSON.stringify({ hook_event_name: 'SessionEnd', session_id: s.session, transcript_path: file, cwd: join(g.root, 'work'), reason: 'exit' }));
  const banked = join(g.home, '.gbrain/transcripts/corpus/sourced');
  for (const f of readdirSync(banked)) if (f.startsWith(s.session)) utimesSync(join(banked, f), new Date(s.at), new Date(s.at));
  return sweep(g);
}

export interface ListRow { id: string; surface: Surface; build: string; wanted: Array<{ fact: string; listed: boolean }>; unwanted: Array<{ fact: string; listed: boolean }>; listed: string[]; startup_text: string; saves: Array<{ at: string; via: Via; speaker: Speaker; fact: string; result: string }>; stored: unknown[] }

export async function play(g: Install, plan: Plan, build: string): Promise<ListRow> {
  g.clock('2026-10-02T09:00:00Z');
  for (const e of plan.entities) await g.gbrain(['put', `projects/${e}`], `---\ntitle: ${title(e)}\ntype: project\n---\n\n${title(e)} is one of our workstreams.\n`);
  const log: ListRow['saves'] = [];
  let open: string | null = null;
  const close = async () => { if (open) { await g.stop(); open = null; } };
  const fenced = plan.saves.filter(s => s.via === 'fenced_page');
  for (const [i, s] of plan.saves.entries()) {
    let result: string;
    if (s.via === 'remember' || s.via === 'extract_facts') {
      if (open !== s.at.slice(0, 10)) { await close(); g.clock(s.at, -5); await g.serve(); open = s.at.slice(0, 10); }
      g.clock(s.at); result = await save(g, s, i);
    } else {
      await close(); g.clock(s.at);
      if (s.via === 'fenced_page' && s !== fenced[0]) continue;
      result = await saveOffline(g, s, fenced);
    }
    log.push({ at: s.at, via: s.via, speaker: s.speaker, fact: s.fact.slice(0, 60), result });
  }
  await close();
  g.clock(plan.as_of, -5); await g.serve(); g.clock(plan.as_of);
  const startup = await g.gbrain(['hook', 'session-start'], JSON.stringify({ hook_event_name: 'SessionStart', session_id: plan.session, source: 'startup', cwd: join(g.root, 'work') }));
  await g.stop();
  const stored = await g.stored();
  const all = [...new Set(plan.saves.map(s => s.fact))];
  const has = (fact: string) => startup.includes(fact);
  return { id: plan.id, surface: g.surface, build, wanted: plan.wanted.map(fact => ({ fact, listed: has(fact) })), unwanted: plan.unwanted.map(fact => ({ fact, listed: has(fact) })), listed: all.filter(has).sort((a, b) => startup.indexOf(a) - startup.indexOf(b)), startup_text: startup, saves: log, stored };
}

/** Answers gbrain's extractor with the notes the turn states, and its embedding calls with hashes or, on request, Voyage's vectors. */
async function upstream(plans: readonly Plan[], realEmbeddings: boolean): Promise<StubUpstream> {
  const stub = await startStubUpstream();
  const notes = new Map(plans.flatMap(p => p.saves).map(s => [s.fact, s]));
  stub.respond('anthropic.messages', r => {
    const text = JSON.stringify([r.body.system, r.body.messages]);
    if (!text.includes(FACTS_EXTRACTOR)) return undefined;
    const facts = [...notes.values()].filter(n => text.includes(JSON.stringify(n.fact).slice(1, -1)));
    return { text: JSON.stringify({ facts: facts.map(n => ({ fact: n.fact, kind: n.kind, entity: n.entity, confidence: n.confidence, notability: 'high', metric: null, value: null, unit: null, period: null })) }) };
  });
  if (realEmbeddings) stub.respond('voyage.embeddings', async r => {
    const res = await fetch('https://api.voyageai.com/v1/embeddings', { method: 'POST', headers: { authorization: `Bearer ${process.env.VOYAGE_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(r.body) });
    if (!res.ok) throw new Error(`Voyage answered ${res.status}`);
    return { status: 200, body: await res.json() };
  });
  return stub;
}

/** A new `gbrain setup claude-code` install; a copied one is refused (`recovery_required`), so each scenario gets its own. */
async function install(g: Install, stub: StubUpstream) {
  rmSync(g.root, { recursive: true, force: true });
  for (const d of ['bin', 'home', 'work']) mkdirSync(join(g.root, d), { recursive: true });
  const bin = join(g.root, 'bin/gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec bun ${join(g.build, 'src/cli.ts')} "$@"\n`); chmodSync(bin, 0o755);
  g.clock('2026-10-01T09:00:00Z');
  mkdirSync(join(g.home, '.gbrain'), { recursive: true });
  await g.gbrain(['setup', 'claude-code', '--capture', '--providers', '--json']);
  await g.gbrain(['config', 'set', 'provider_base_urls.voyage', stub.upstreams.voyage]);
  await g.gbrain(['config', 'set', 'facts.default_visibility', 'world']);
}

async function main(argv: readonly string[]): Promise<number> {
  const flag = (n: string, d?: string) => { const i = argv.indexOf(n), v = i >= 0 ? argv[i + 1] : d; if (v === undefined) throw new Error(`${n} is required`); return v; };
  const build = resolve(flag('--gbrain')), out = resolve(flag('--output')), surface = flag('--surface', 'default') as Surface, workers = Number(flag('--workers', '2'));
  if (!existsSync(FAKETIME_LIB)) throw new Error(`libfaketime isn't at ${FAKETIME_LIB}: apt-get install faketime, or set FAKETIME_LIB`);
  const extra = argv.includes('--scenarios') ? JSON.parse(readFileSync(flag('--scenarios'), 'utf8')) as Plan[] : null;
  const only = argv.includes('--only') ? new Set(flag('--only').split(',')) : null;
  const plans = (extra ?? loadSessionStartDataset().scenarios.filter(s => s.id !== LEFT_OUT).map(planOf)).filter(p => !only || only.has(p.id));
  const commit = spawnSync('git', ['-C', build, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const stub = await upstream(plans, argv.includes('--real-embeddings'));
  mkdirSync(out, { recursive: true });
  const file = join(out, `${surface}.jsonl`), done = new Set(existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => (JSON.parse(l) as ListRow).id) : []);
  const queue = plans.filter(p => !done.has(p.id));
  await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async (_, w) => {
    const root = `/tmp/gbrain-startup-list/${process.pid}-${w}`;
    for (let p = queue.shift(); p; p = queue.shift()) {
      const t0 = Date.now(), g = new Install(root, build, surface, stub);
      await install(g, stub);
      const row = await play(g, p, commit);
      appendFileSync(file, JSON.stringify(row) + '\n');
      console.log(`${row.id} wanted ${row.wanted.filter(x => x.listed).length}/${row.wanted.length}, unwanted ${row.unwanted.filter(x => x.listed).length}/${row.unwanted.length}, ${row.listed.length} notes listed, ${Math.round((Date.now() - t0) / 1000)} s`);
    }
    rmSync(root, { recursive: true, force: true });
  }));
  stub.close();
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

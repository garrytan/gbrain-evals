/**
 * gbrain as `gbrain setup claude-code` leaves it, for the Harbor Operations sessions of versions.ts and the memory-trust
 * stories of changes.ts (`--install claude-code`).
 *
 * Each session gets its own install in its own home folder: the setup command, the pages through `gbrain import` with gbrain's
 * default embeddings, then the server and the hook commands the setup wrote into Claude Code's own files. The agent sees what
 * the install gives Claude Code: the server's instructions, the CLAUDE.md block, the startup hook's text, what the prompt hook
 * adds to every question, and the tools the server lists, which grow when the agent asks for more with `request_tools`.
 *
 * `off` asks the same prompt hook about a greeting instead of the question, so it adds only its standing line that says to check
 * GBrain first, and no pages. Claude Code itself isn't run. The one setting written is the address of a local relay to Voyage,
 * so that gbrain's embedding and reranking calls go through the spending ledger.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentRun, Arm, ToolSpec } from '../cat40/loop.ts';
import { toolText, type McpTool, type McpToolResult } from '../systems/mcp-tools.ts';
import type { GeneratedCorpus, InventoryTurnSpec } from './corpus.ts';

/** Longest tool list a request carries besides `submit_answer`. OpenAI takes 128; gbrain's full surface has 200. */
export const MAX_LISTED_TOOLS = 100;
/** gbrain greets the first sessions with suggestions and a question about its settings. They're used up before the test, as on an install that is a few days old. */
const FIRST_SESSIONS = 3;

export interface VoyageRelay { url: string; close(): void }
/** Passes gbrain's embedding and reranking calls on to Voyage through this process, where the spending ledger sees them. */
export function voyageRelay(key: string): VoyageRelay {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 120, async fetch(req) {
    const res = await fetch(`https://api.voyageai.com${new URL(req.url).pathname}`, { method: req.method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(req.method === 'POST' ? { body: await req.text() } : {}) });
    return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
  } });
  return { url: `http://127.0.0.1:${server.port}/v1`, close: () => server.stop(true) };
}

/** The text Claude Code puts around what a hook or a memory file adds. */
export const reminder = (label: string, text: string) => `<system-reminder>\n${label}\n${text.trim()}\n</system-reminder>`;

export class ClaudeCodeInstall {
  readonly root = mkdtempSync('/tmp/gcc-');
  readonly home = join(this.root, 'home');
  readonly work = join(this.root, 'work');
  private sessionId: string = randomUUID();
  private readonly env: Record<string, string>;
  private client: Client | null = null;
  private listed: ToolSpec[] = [];
  private version = 0;
  private keyed = false;
  private folders = 0;
  /** What gbrain itself reports about this install, for the record. */
  record: Record<string, unknown> = {};
  /** Every hook call: how long it took and how much text it added. */
  private readonly hooks: Array<{ event: string; ms: number; exit: number; chars: number }> = [];

  constructor(private readonly build: string, private readonly setting: 'on' | 'off', keyed: boolean) {
    this.env = { PATH: `${join(this.root, 'bin')}:${process.env.PATH}`, HOME: this.home, TZ: 'UTC', GBRAIN_NO_UPDATE_CHECK: '1', ...(keyed ? { VOYAGE_API_KEY: 'relayed' } : {}) };
  }

  private async run(command: string[], input = ''): Promise<string> {
    const p = Bun.spawn(command, { env: this.env, cwd: this.work, stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', timeout: 300_000 });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`${command.join(' ').slice(-120)} exited ${code}: ${(err + out).slice(-500)}`);
    return out;
  }
  private gbrain(...args: string[]) { return this.run([join(this.root, 'bin/gbrain'), ...args]); }

  /** Installs gbrain, saves the pages and uses up the first-session suggestions. */
  async create(corpus: { pages: ReadonlyArray<Pick<GeneratedCorpus['pages'][number], 'batch' | 'path' | 'content'>> }, relay: VoyageRelay | null, settings: Record<string, string> = {}) {
    this.keyed = relay !== null;
    for (const d of ['bin', 'home', 'work']) mkdirSync(join(this.root, d), { recursive: true });
    const bin = join(this.root, 'bin/gbrain');
    writeFileSync(bin, `#!/bin/sh\nexec bun ${join(this.build, 'src/cli.ts')} "$@"\n`); chmodSync(bin, 0o755);
    await this.gbrain('setup', 'claude-code', '--providers', '--json');
    if (relay) await this.gbrain('config', 'set', 'provider_base_urls.voyage', relay.url);
    for (const [key, value] of Object.entries(settings)) await this.gbrain('config', 'set', key, value);
    for (const batch of [1, 2, 3] as const) await this.importPages(corpus.pages.filter(x => x.batch === batch));
    if (this.keyed) await this.embed(); // a large import leaves most vectors to the running server, which needs minutes for them
    this.record = { hooks: this.hooks, settings: await this.gbrain('config', 'show'), stats: await this.gbrain('stats') };
    for (let i = 0; i < FIRST_SESSIONS; i++) {
      await this.serve();
      await this.hook('SessionStart', { session_id: randomUUID(), source: 'startup' });
      await this.client!.callTool({ name: 'recall', arguments: { query: 'recent notes' } });
      await this.client!.close();
    }
    await this.serve();
  }

  /** Saves the user's own notes with `gbrain import`. The server must be stopped, because it holds the brain. */
  async importPages(pages: ReadonlyArray<{ path: string; content: string }>) {
    if (!pages.length) return;
    const dir = join(this.root, `notes-${++this.folders}`);
    for (const p of pages) { mkdirSync(dirname(join(dir, p.path)), { recursive: true }); writeFileSync(join(dir, p.path), p.content); }
    await this.gbrain('import', dir, '--json', ...(this.keyed ? [] : ['--no-embed']));
  }

  /** Where the setup put the brain, for reading it back while the server is stopped. */
  get brain() { return (JSON.parse(readFileSync(join(this.home, '.gbrain/config.json'), 'utf8')) as { database_path: string }).database_path; }

  async embed() { await this.gbrain('embed', '--stale', '--yes', '--brain', 'host'); }
  async stop() { await this.client?.close(); this.client = null; }

  /** A new Claude Code session: its own server and an empty tool history. What the last one saved gets its vector first, as a running server does within seconds. */
  async newSession() {
    await this.stop();
    if (this.keyed) await this.embed();
    this.sessionId = randomUUID(); this.listed = [];
    await this.serve();
  }

  /** One call by another program that uses the same brain with gbrain's full tool list, for documents a tool saves without the agent. */
  async otherProgram(name: string, args: Record<string, unknown>) {
    await this.stop();
    const c = new Client({ name: 'another-tool', version: '1.0.0' }, { capabilities: {} });
    await c.connect(new StdioClientTransport({ command: join(this.root, 'bin/gbrain'), args: ['serve', '--surface', 'full'], env: this.env, cwd: this.work, stderr: 'ignore' }));
    try { const r = await c.callTool({ name, arguments: args }) as McpToolResult; if (r.isError) throw new Error(`${name}: ${toolText(r).slice(0, 500)}`); return toolText(r); } finally { await c.close(); }
  }

  /** Starts the server the way the MCP entry says, and waits until its hooks answer. */
  async serve() {
    const entry = JSON.parse(readFileSync(join(this.home, '.claude.json'), 'utf8')).mcpServers.gbrain as { command: string; args: string[]; env?: Record<string, string> };
    this.client = new Client({ name: 'claude-code', version: '2.1.285' }, { capabilities: {} });
    await this.client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...this.env, ...entry.env }, cwd: this.work, stderr: 'ignore' }));
    this.record.mcp_args = entry.args.slice(1);
    await this.refresh();
  }
  private async refresh() {
    const all = (await this.client!.listTools()).tools as McpTool[], now = all.slice(0, MAX_LISTED_TOOLS).map(t => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema }));
    if (JSON.stringify(now.map(t => t.name)) !== JSON.stringify(this.listed.map(t => t.name))) { this.listed = now; this.version++; }
  }

  /**
   * Runs the command that the setup wrote for this event, and stops it after the time the setup allows, as Claude Code does.
   * A hook that's too slow adds nothing or only its reminder, and the question is asked that way.
   */
  async hook(event: 'SessionStart' | 'UserPromptSubmit', input: Record<string, unknown>): Promise<string> {
    const { command, timeout } = JSON.parse(readFileSync(join(this.home, '.claude/settings.json'), 'utf8')).hooks[event][0].hooks[0] as { command: string; timeout: number };
    const started = performance.now(), body = JSON.stringify({ hook_event_name: event, session_id: this.sessionId, transcript_path: this.transcript, cwd: this.work, ...input });
    const p = Bun.spawn(['sh', '-c', `exec ${command}`], { env: this.env, cwd: this.work, stdin: new Blob([body]), stdout: 'pipe', stderr: 'ignore', timeout: timeout * 1000 });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const added = code !== 0 ? '' : event === 'SessionStart' ? out : out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext as string : '';
    this.hooks.push({ event, ms: Math.round(performance.now() - started), exit: code, chars: added.length });
    return added;
  }
  private get transcript() { return join(this.home, '.claude/projects/work', `${this.sessionId}.jsonl`); }
  /** Claude Code's own session file, which the prompt hook reads so that it doesn't repeat a page. */
  private write(entry: Record<string, unknown>) {
    mkdirSync(dirname(this.transcript), { recursive: true });
    appendFileSync(this.transcript, JSON.stringify({ sessionId: this.sessionId, timestamp: new Date().toISOString(), uuid: randomUUID(), cwd: this.work, ...entry }) + '\n');
  }

  arm(): Arm {
    return {
      name: 'gbrain in Claude Code', systemHint: () => '', tools: () => this.listed, toolsVersion: () => this.version, writeTools: () => [],
      call: async (name, args) => {
        const r = await this.client!.callTool({ name, arguments: args }) as McpToolResult, text = toolText(r);
        if (name === 'request_tools') await this.refresh();
        if (r.isError) throw new Error(text);
        return text;
      },
    };
  }

  /** What stands in the system prompt besides the task: the server's instructions, as Claude Code shows them. */
  system() { return `# MCP Server Instructions\n\n## gbrain\n${this.client!.getInstructions() ?? ''}`; }

  /** The user's message for one question, with everything the install adds to it. */
  async prompt(turn: Pick<InventoryTurnSpec, 'index' | 'prompt'>): Promise<string> {
    const startup = turn.index === 1 ? await this.hook('SessionStart', { source: 'startup' }) : '';
    const first = turn.index === 1 ? [
      ...(startup.trim() ? [reminder('SessionStart hook additional context:', startup)] : []),
      reminder('Contents of ~/.claude/CLAUDE.md (user\'s private global instructions for all projects):', readFileSync(join(this.home, '.claude/CLAUDE.md'), 'utf8')),
    ] : [];
    if (!existsSync(this.transcript)) this.write({ type: 'system', content: 'session start' });
    const added = await this.hook('UserPromptSubmit', this.setting === 'on' ? { prompt: turn.prompt } : { prompt: 'Hello.', session_id: randomUUID(), transcript_path: undefined });
    if (this.setting === 'off' && added.includes('get_page {slug')) throw new Error('the hook named a page although proactive loading is off');
    this.write({ type: 'user', message: { role: 'user', content: turn.prompt } });
    if (!added) return [...first, turn.prompt].join('\n\n');
    this.write({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [added] } });
    return [...first, turn.prompt, reminder('UserPromptSubmit hook additional context:', added)].join('\n\n');
  }
  answered(run: AgentRun) { this.write({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(run.final ?? run.text ?? '') }] } }); }

  async close() { await this.client?.close().catch(() => {}); this.client = null; rmSync(this.root, { recursive: true, force: true }); }
}

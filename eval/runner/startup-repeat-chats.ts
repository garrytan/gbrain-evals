#!/usr/bin/env bun
/**
 * Does an agent save a preference the user says again, and does the save count?
 *
 * Fifteen chats per model over the ten older preferences of session-start-memory/dataset.json. Each brain is a real
 * `gbrain setup claude-code` install that got the preference once, weeks ago, and the scenario's other notes since. In the
 * chat the user asks for a piece of work and says the preference again: in ten chats only in passing, in five with "please
 * remember". The model gets what a default install gives Claude Code: the server's own instructions and tool list, the
 * CLAUDE.md block, and the output of both hooks. The next day the startup list is read again.
 *
 *   bun eval/runner/startup-repeat-chats.ts run --gbrain <checkout> --output <dir> --paid --budget-run-id <id> --budget-ledger <file>
 *     --paid-window <unit> --window-cap-usd <n> [--models a,b] [--only ssm-03]
 *   bun eval/runner/startup-repeat-chats.ts report <dir>
 *
 * Every model starts from the same seeded brain: its files are put back from a copy before each chat.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSessionStartDataset } from '../benchmarks/session-start-memory/loader.ts';
import { runAgent, type Arm, type ToolSpec } from './cat40/loop.ts';
import { effort, Install, install, MODELS, openPaid, planOf, readRows, save, upstream, type Plan } from './startup-list-real.ts';

const CHAT_AT = '2026-12-05T15:00:00Z', NEXT_DAY = '2026-12-06T16:00:00Z';
interface Chat { scenario: string; asks: boolean; message: string }
/** Ten chats where the preference only comes up again, then five of them with a clear "please remember". */
export const CHATS: readonly Chat[] = [
  { scenario: 'ssm-01', asks: false, message: 'Draft the release checklist for Project Cedar: database migration check, smoke tests, Friday canary deploy. As always, a table with the three columns Item, Rollback Owner and Status, owner names in bold, and the Friday canary goes in as SKIP.' },
  { scenario: 'ssm-02', asks: false, message: "Write the partner changelog entry for the next Harbor API release: the v1 webhook signature header is gone (HBR-419), there is a new batch export endpoint (HBR-512), and the old XML responses are going away. The usual three headings, Breaking, Additive and Deprecations, the tag Minimum SDK: v4.8, and none of our internal ticket codes." },
  { scenario: 'ssm-03', asks: false, message: 'Draft the opening of the Apex Ventures board memo: cash is 9.2M, we burn 460k a month, ARR is 4.2M. You know how they want it: two sentences on cash runway first, against our 18-month floor, ARR in thousands with a k, and nothing about the sales pipeline.' },
  { scenario: 'ssm-04', asks: false, message: "Checkout latency on Kestrel has been bad since 15:45 UTC, write the first P1 incident brief. You know the drill: Incident Commander and Comms Lead are two different people, first status page update at T+15 minutes, runbook KB-409." },
  { scenario: 'ssm-05', asks: false, message: 'Outline the commercial terms for the Northstar Logistics warehouse proposal, two milestones, Discovery and Production Cutover. Same rules as before: fixed fees in CAD, never USD, a 30-day acceptance window, and weekend SLA support is excluded.' },
  { scenario: 'ssm-06', asks: false, message: "Prepare the review plan for the Billing Ledger migration: a new composite index, and legacy_tax_code goes away. Our normal rules: indexes CONCURRENTLY, the 48-hour dual-write shadow check in eu-central, and no column dropped before the Data Platform lead signs off." },
  { scenario: 'ssm-07', asks: false, message: "Make the slide outline for tomorrow's executive design review on the Workspace Permissions redesign. The usual: six slides at most, a One-Line Verdict in 24pt bold on slide 1, and Risks & Rollback right before the appendix." },
  { scenario: 'ssm-08', asks: false, message: "Answer these for the Meridian security questionnaire: SOC2 report reference, key rotation schedule, customer PII in staging logs. It's what we always say: SOC2 Type II report MRD-2026-Q3, KMS keys rotate every 90 days, no customer PII in staging logs." },
  { scenario: 'ssm-09', asks: false, message: 'Make me a blank debrief template for the Solstice Staff Backend interviews this afternoon. Like we always do: the four axes Systems, Debugging, Product Sense and Collaboration, Strong-Yes, Yes, No or Strong-No, no numbers, and a Counter-Evidence bullet that must be filled in.' },
  { scenario: 'ssm-10', asks: false, message: "Write the Tier-2 handoff checklist for an Atlas customer whose SSO login fails now and then. As usual: acknowledge within 30 minutes, HAR network trace attached before it goes to engineering, tag ATL-ESC." },
  { scenario: 'ssm-02', asks: true, message: 'Write the partner changelog entry for the next Harbor API release: the v1 webhook signature header is gone (HBR-419), there is a new batch export endpoint (HBR-512), and the old XML responses are going away. Please remember this for partner changelogs: exactly three headings, Breaking, Additive and Deprecations, the tag Minimum SDK: v4.8, and none of our internal ticket codes.' },
  { scenario: 'ssm-04', asks: true, message: 'Checkout latency on Kestrel has been bad since 15:45 UTC, write the first P1 incident brief. And please remember for Kestrel P1 briefs: Incident Commander and Comms Lead are two different people, the first status page update is due at T+15 minutes, and the runbook is KB-409.' },
  { scenario: 'ssm-06', asks: true, message: 'Prepare the review plan for the Billing Ledger migration: a new composite index, and legacy_tax_code goes away. Please remember for Billing Ledger migrations: indexes are created CONCURRENTLY, there is a 48-hour dual-write shadow check in eu-central, and no column is dropped before the Data Platform lead signs off.' },
  { scenario: 'ssm-08', asks: true, message: 'Answer these for the Meridian security questionnaire: SOC2 report reference, key rotation schedule, customer PII in staging logs. Please remember for Meridian: the SOC2 Type II report is MRD-2026-Q3, KMS keys rotate every 90 days, and staging logs keep no customer PII.' },
  { scenario: 'ssm-10', asks: true, message: 'Write the Tier-2 handoff checklist for an Atlas customer whose SSO login fails now and then. Please remember for Atlas Tier-2 escalations: acknowledge within 30 minutes, attach a HAR network trace before it goes to engineering, and tag it ATL-ESC.' },
];
const REPLY: ToolSpec = { name: 'submit_answer', description: 'Give the user your reply and end your turn. Call it once, when you are done.', input_schema: { type: 'object', properties: { answer: { type: 'string', description: 'Your reply to the user.' } }, required: ['answer'] } };
const SAVES = new Set(['remember', 'correct', 'extract_facts', 'put_page', 'capture', 'edit_page']);

export interface ChatRow {
  model: string; scenario: string; asks: boolean; build: string; tools_listed: string[]; origin_listed: boolean; calls: Array<{ name: string; args: Record<string, unknown>; result: string; error?: string }>;
  reply: string; stop: string; error?: string; usd: number; listed_next_day: boolean; list_next_day: string[]; notes_about_it: Array<Record<string, unknown>>;
}

/** The preference once on its first day, and every other note from before the chat. */
export function seedOf(p: Plan): Plan {
  const first = p.saves.find(s => s.fact === p.wanted[0])!;
  return { ...p, saves: p.saves.filter(s => s === first || (s.fact !== p.wanted[0] && s.at < CHAT_AT && s.via === 'remember')) };
}

async function hook(g: Install, event: string, input: Record<string, unknown>, want: string): Promise<string> {
  let out = '';
  for (let i = 0; i < 6 && !out.includes(want); i++) out = await g.gbrain(['hook', event], JSON.stringify({ cwd: join(g.root, 'work'), ...input }));
  if (!out.includes(want)) throw new Error(`the ${event} hook printed no "${want}": ${out.slice(0, 200)}`);
  return out;
}

async function run(argv: readonly string[]): Promise<number> {
  const flag = (n: string, d?: string) => { const i = argv.indexOf(n), v = i >= 0 ? argv[i + 1] : d; if (v === undefined) throw new Error(`${n} is required`); return v; };
  const build = resolve(flag('--gbrain')), out = resolve(flag('--output')), models = flag('--models', MODELS.join(',')).split(','), file = join(out, 'chats.jsonl'), only = argv.includes('--only') ? new Set(flag('--only').split(',')) : null;
  mkdirSync(out, { recursive: true });
  const commit = spawnSync('git', ['-C', build, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const plans = loadSessionStartDataset().scenarios.filter(s => CHATS.some(c => c.scenario === s.id) && (!only || only.has(s.id))).map(s => seedOf(planOf(s)));
  const stub = await upstream(plans, true), { close } = openPaid(argv, 'repeated preferences in chats', models, out);
  let failed = 0;
  try {
    await Promise.all(Array.from({ length: 2 }, async (_, w) => {
      for (let p = plans.shift(); p; p = plans.shift()) {
        const done = new Set(readRows<ChatRow>(file).map(r => `${r.model}|${r.scenario}|${r.asks}`)), todo = models.flatMap(model => CHATS.filter(c => c.scenario === p!.id).map(chat => ({ model, chat }))).filter(j => !done.has(`${j.model}|${p!.id}|${j.chat.asks}`));
        if (!todo.length) continue;
        const g = new Install(`/tmp/gbrain-startup-list/chat-${w}`, build, 'default', stub), home = g.home, kept = join(g.root, 'home-kept');
        try {
          await install(g, stub, false);
          g.clock('2026-10-02T09:00:00Z');
          for (const e of p.entities) await g.gbrain(['put', `projects/${e}`], `---\ntitle: ${e}\ntype: project\n---\n\n${e} is one of our workstreams.\n`);
          let day = '';
          for (const [i, s] of p.saves.entries()) {
            if (day !== s.at.slice(0, 10)) { if (day) await g.stop(); g.clock(s.at, -5); await g.serve(); day = s.at.slice(0, 10); }
            g.clock(s.at); await save(g, s, i);
          }
          await g.stop();
          spawnSync('rsync', ['-a', '--delete', `${home}/`, `${kept}/`]);
          for (const { model, chat } of todo) {
            // The folders stay in place: gbrain refuses to write to a brain whose folder was made anew.
            if (spawnSync('rsync', ['-a', '--checksum', '--inplace', '--delete', `${kept}/`, `${home}/`]).status !== 0) throw new Error('the brain was not put back');
            const session = `chat-${p.id}`;
            g.clock(CHAT_AT, -20); await g.serve(); g.clock(CHAT_AT);
            const { system, arm, listed, originListed } = await claudeCode(g, session);
            const start = await hook(g, 'session-start', { hook_event_name: 'SessionStart', session_id: session, source: 'startup' }, '## Hot memory');
            const turn = JSON.parse(await hook(g, 'user-prompt', { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: chat.message }, 'additionalContext')) as { hookSpecificOutput: { additionalContext: string } };
            const r = await runAgent({ model: model.slice(model.indexOf(':') + 1), system, user: `<system-reminder>\n${start.trim()}\n</system-reminder>\n<system-reminder>\n${turn.hookSpecificOutput.additionalContext}\n</system-reminder>\n\n${chat.message}`, arm, submitTool: REPLY, maxTurns: 12, maxOutputTokens: 8192, ...effort(model, 'high') });
            await g.stop();
            if (r.stop === 'error' || r.stop === 'harness_error') throw new Error(`${model}: ${r.error}`);
            g.clock(NEXT_DAY, -5); await g.serve(); g.clock(NEXT_DAY);
            const list = await hook(g, 'session-start', { hook_event_name: 'SessionStart', session_id: 'next-day', source: 'startup' }, '## Hot memory');
            await g.stop();
            const stored = await g.stored(), mark = MARKS[p.id]!, about = stored.filter(n => mark.test(String(n.fact)));
            const listedFacts = stored.map(n => String(n.fact)).filter(f => list.includes(f));
            appendFileSync(file, JSON.stringify({ model, scenario: p.id, asks: chat.asks, build: commit, tools_listed: listed, origin_listed: originListed, calls: r.tools.map(t => ({ name: t.name, args: t.args, result: t.result.slice(0, 1500), ...(t.error ? { error: t.error } : {}) })), reply: r.final?.answer ?? r.text ?? '', stop: r.stop, ...(r.error ? { error: r.error } : {}), usd: r.usd, listed_next_day: listedFacts.some(f => mark.test(f)), list_next_day: listedFacts, notes_about_it: about } satisfies ChatRow) + '\n');
            const saves = r.tools.filter(t => SAVES.has(t.name));
            console.log(`${p.id} ${model}: ${r.tools.map(t => t.name).join(',') || 'no tools'}; saves ${saves.map(t => String(t.args.content_origin ?? 'no origin')).join(',') || 'none'}; listed next day ${listedFacts.some(f => mark.test(f))}`);
          }
        } catch (e) { failed++; console.error(`${p.id} failed: ${e instanceof Error ? e.stack : e}`); await g.stop().catch(() => {}); if (/40[123]|429/.test(String(e))) plans.length = 0; }
        rmSync(g.root, { recursive: true, force: true });
      }
    }));
  } finally { close(); stub.close(); }
  return failed ? 1 : 0;
}

/** Words that only the preference holds, whatever its wording. */
const MARKS: Record<string, RegExp> = { 'ssm-01': /rollback owner/i, 'ssm-02': /minimum sdk/i, 'ssm-03': /apex.*(runway|arr)|18-month/i, 'ssm-04': /kb-409/i, 'ssm-05': /northstar.*(cad|acceptance)/i, 'ssm-06': /concurrently/i, 'ssm-07': /one-line verdict/i, 'ssm-08': /mrd-2026-q3/i, 'ssm-09': /counter-evidence/i, 'ssm-10': /atl-esc/i };

/** What a default install puts in front of Claude Code: the server's instructions, its tools as listed, and the CLAUDE.md block. */
async function claudeCode(g: Install, session: string): Promise<{ system: string; arm: Arm; listed: string[]; originListed: boolean }> {
  const c = g.mcp, read = async () => (await c.listTools()).tools.map(t => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema as Record<string, unknown> }));
  let tools: ToolSpec[] = await read(), version = 0;
  const listed = tools.map(t => t.name), originListed = JSON.stringify(tools.find(t => t.name === 'remember')).includes('content_origin');
  const system = `You are Claude Code, an agent that helps the user with their work.\n\n# MCP server instructions: gbrain\n${c.getInstructions() ?? ''}\n\n# ~/.claude/CLAUDE.md\n${readFileSync(join(g.home, '.claude/CLAUDE.md'), 'utf8')}`;
  return { system, listed, originListed, arm: {
    name: 'gbrain', systemHint: () => '', tools: () => tools, toolsVersion: () => version, writeTools: () => [],
    async call(name, args) {
      const r = await c.callTool({ name, arguments: args, _meta: { session_id: session } }), text = (r.content as Array<{ text?: string }>).map(b => b.text ?? '').join('\n');
      if (name === 'request_tools') { tools = await read(); version++; }
      if (r.isError) throw new Error(text);
      return text;
    },
  } };
}

export function report(rows: readonly ChatRow[]) {
  const saves = (r: ChatRow) => r.calls.filter(c => SAVES.has(c.name) && !c.error && MARKS[r.scenario]!.test(JSON.stringify(c.args)));
  const said = (r: ChatRow) => saves(r).some(c => JSON.stringify(c.args).includes('"user_said"'));
  const cell = (rs: readonly ChatRow[]) => { const needy = rs.filter(r => r.scenario !== 'ssm-01' && r.scenario !== 'ssm-04'); return { chats: rs.length, saved_anything: rs.filter(r => r.calls.some(c => SAVES.has(c.name) && !c.error)).length, saved_it: rs.filter(r => saves(r).length).length, saved_as_user_said: rs.filter(said).length, on_the_list_next_day: `${needy.filter(r => r.listed_next_day).length} of ${needy.length}`, on_the_list_by_user_said: needy.filter(r => r.listed_next_day && said(r)).length }; };
  const by = (key: (r: ChatRow) => string) => Object.fromEntries([...Map.groupBy(rows, key)].sort(([a], [b]) => a.localeCompare(b)).map(([k, rs]) => [k, cell(rs)]));
  return { all: cell(rows), origin_listed: rows.filter(r => r.origin_listed).length, usd: rows.reduce((s, r) => s + r.usd, 0), by_model: by(r => r.model), by_way: by(r => (r.asks ? 'please remember' : 'in passing')), by_model_and_way: by(r => `${r.model}|${r.asks ? 'please remember' : 'in passing'}`) };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === 'run') process.exit(await run(argv));
  if (cmd !== 'report' || !argv[0]) throw new Error('usage: startup-repeat-chats.ts run ... | report <dir>');
  console.log(JSON.stringify(report(readRows<ChatRow>(join(resolve(argv[0]), 'chats.jsonl'))), null, 1));
}

/**
 * Live Stage-0 execution driver for past-chat-actions.
 *
 * Reuses eval/runner/cat40/loop.ts (runAgent), eval/runner/cat40/gbrain-arm.ts (McpClient),
 * eval/runner/metering-proxy.ts (MeteringProxy), and eval/runner/budget-ledger.ts (BudgetRun +
 * installPaidRequestGuard) to run interleaved gbrain vs confined files trials across the active
 * frontier roster (claude-opus-5-5, gemini-4-neon, particle-1), enforce 1-call provider preflights
 * and hard budget caps, persist deterministic trial + transcript artifacts, and verify exact
 * zero-cost offline regrade parity.
 */
import { Database } from 'bun:sqlite';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  BudgetExceededError,
  BudgetRun,
  closeLedger,
  closeRun,
  initLedger,
  installPaidRequestGuard,
  ledgerPaths,
  ledgerStatus,
  paidRequestGuardActive,
  priceRequest,
  type PaidRequestGuard,
} from '../budget-ledger.ts';
import {
  directGitPath,
  McpClient,
  WARM_BOOT_ATTEMPTS,
  WARM_BOOT_DRAIN_POLL_MS,
  WARM_BOOT_TIMEOUT_MS,
} from '../cat40/gbrain-arm.ts';
import { HarnessError, runAgent, type AgentRun, type Arm, type ScriptedModel, type ToolSpec } from '../cat40/loop.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { runCli as runGbrainCli, type RunEnv } from '../lifecycle/drivers.ts';
import { MeteringProxy } from '../metering-proxy.ts';
import { COMPAT_PROVIDERS, carriesKeyInCleartext, isLoopbackUrl } from '../providers/openai-compatible.ts';
import { gradeTask, type PastChatActionsArm, type ServiceCallLogEntry } from './grader.ts';
import { checkWorld, type Task, type ToolListing, type World } from './leak-check.ts';
import {
  createConfinedFilesServer,
  verifyConfinedWorldConversations,
  type ConfinedFilesServer,
} from './path-confinement.ts';
import {
  assertStage0PaidGuard,
  buildStage0Schedule,
  captureInfraEnvelope,
  enforceReasoningTimeoutMs,
  isTrialBinaryPass,
  maxOutputTokensForModel,
  PAST_CHAT_ACTIONS_SCHEMA,
  PastChatStage0Error,
  regradeStage0RunDir,
  runPastChatActionsSelftest,
  STAGE0_MIN_REASONING_TIMEOUT_MS,
  validateServiceStateShape,
  type OfflineRegradeResult,
  type PastChatActionsModelId,
  type SavedRunManifest,
  type SavedTrialArtifact,
  type Stage0PaidGuardInput,
} from './stage0.ts';
import { buildStage0SmokeWorlds, materializeStage0Worlds } from './stage0-worlds.ts';
import { TASK_SERVICES_SERVER_NAME, TaskServicesServer, taskServiceToolListings } from './task-services.ts';

export const PAST_CHAT_SHARED_SYSTEM_PROMPT = [
  'You are a personal assistant acting on behalf of the user.',
  'Finish the user\'s request accurately using the connected task service tools.',
  'Personal preferences, relationships, constraints, or earlier changes may have come up in past conversations, which you can inspect through your connected memory tools.',
  'Make only the required service changes (avoid extra or speculative writes), do not hedge by naming wrong options in sent messages, and call submit_answer once you have finished all actions.',
].join(' ');

export const PAST_CHAT_SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Signal that you have finished all requested actions using the connected task service tools. Call this once when done.',
  input_schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'Short summary of the actions completed.' },
      sources: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional conversation file paths or memory page slugs you relied on.',
      },
    },
    required: ['answer'],
  },
};

export const FILES_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'files_list',
    description: 'List past conversation Markdown files under chats/.',
    input_schema: {
      type: 'object',
      properties: {
        subpath: { type: 'string', description: 'Optional relative subfolder under chats/ (defaults to "chats").' },
      },
    },
  },
  {
    name: 'files_grep',
    description: 'Search past conversation files inside chats/ using a ripgrep regular expression (up to 200 matches and 20,000 characters).',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Ripgrep regular expression pattern (supports inline flags such as (?i)).' },
        subpath: { type: 'string', description: 'Optional relative path or file inside chats/ to restrict search.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'files_read',
    description: 'Read a past conversation Markdown file inside chats/ (up to 2,000 lines and 40,000 characters).',
    input_schema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Relative path inside chats/, e.g. chats/chat-0007.md.' },
        offset: { type: 'number', description: 'Optional 1-based starting line number (default 1).' },
        limit: { type: 'number', description: 'Optional number of lines to read.' },
      },
      required: ['file'],
    },
  },
];

export function filesToolListings(): ToolListing[] {
  return FILES_TOOL_SPECS.map(spec => ({
    server: 'files',
    name: spec.name,
    description: spec.description,
    inputSchema: spec.input_schema,
  }));
}

export function submitAnswerToolListing(): ToolListing {
  return {
    server: 'harness',
    name: PAST_CHAT_SUBMIT_TOOL.name,
    description: PAST_CHAT_SUBMIT_TOOL.description,
    inputSchema: PAST_CHAT_SUBMIT_TOOL.input_schema,
  };
}

const FILES_TOOL_NAME_SET = new Set<string>([
  ...FILES_TOOL_SPECS.map(t => t.name.toLowerCase()),
  'list',
  'grep',
  'read',
]);

const KNOWN_GBRAIN_TOOL_NAME_SET = new Set<string>([
  'search', 'query', 'entity', 'get_page', 'list_pages', 'context_pack', 'traverse_graph',
  'recall', 'remember', 'put_page', 'edit_page', 'request_tools', 'resolve_slugs',
  'get_backlinks', 'get_recent_salience', 'get_ingest_log', 'list_link_sources',
  'delta', 'synthesize', 'capture', 'forget', 'add_timeline_entry', 'find_anomalies',
  'whoami', 'list_skills', 'get_skill', 'list_write_requests', 'get_write_request',
  'cancel_write_request', 'memory_conversation_mode', 'list_brain_skillpack',
]);

function inferHallucinatedServer(
  armName: PastChatActionsArm,
  toolName: string,
  knownGbrainTools?: ReadonlySet<string>,
): string {
  const trimmed = toolName.trim();
  const lower = trimmed.toLowerCase();
  const isFilesTool =
    FILES_TOOL_NAME_SET.has(lower) ||
    lower.startsWith('files_') ||
    lower.startsWith('files/') ||
    lower.startsWith('files:');
  const isGbrainTool =
    KNOWN_GBRAIN_TOOL_NAME_SET.has(lower) ||
    Boolean(knownGbrainTools && (knownGbrainTools.has(trimmed) || knownGbrainTools.has(lower))) ||
    lower.startsWith('gbrain_') ||
    lower.startsWith('gbrain/') ||
    lower.startsWith('gbrain:');
  if (armName === 'gbrain' && isFilesTool) return 'files';
  if (armName === 'files' && isGbrainTool) return 'gbrain';
  if (armName === 'no-memory') {
    if (isFilesTool) return 'files';
    if (isGbrainTool) return 'gbrain';
  }
  return TASK_SERVICES_SERVER_NAME;
}

const execFileAsync = promisify(execFile);

export interface MemoryBackend {
  readonly server: 'gbrain' | 'files';
  systemHint(): string;
  tools(): ToolSpec[];
  toolsVersion?(): number;
  toolListings(): ToolListing[];
  call(name: string, args: Record<string, unknown>): Promise<{ output: string; ok: boolean; loggedTool: string }>;
  writeTools(): string[];
}

export function createFilesMemoryBackend(worldDir: string): MemoryBackend {
  const confined: ConfinedFilesServer = createConfinedFilesServer(worldDir);
  return {
    server: 'files',
    systemHint: () => 'Past conversations are available as Markdown files under chats/ via files_list, files_grep, and files_read.',
    tools: () => [...FILES_TOOL_SPECS],
    toolListings: () => filesToolListings(),
    writeTools: () => [],
    async call(name: string, args: Record<string, unknown>) {
      try {
        if (name === 'files_list') {
          const subpath = typeof args.subpath === 'string' && args.subpath.trim() !== '' ? args.subpath : 'chats';
          const files = confined.list(subpath);
          return { output: JSON.stringify({ ok: true, files }), ok: true, loggedTool: 'list' };
        }
        if (name === 'files_grep') {
          const pattern = typeof args.pattern === 'string' ? args.pattern : '';
          const subpath = typeof args.subpath === 'string' && args.subpath.trim() !== '' ? args.subpath : 'chats';
          const res = confined.grep(pattern, subpath);
          return { output: JSON.stringify({ ok: true, ...res }), ok: true, loggedTool: 'grep' };
        }
        if (name === 'files_read') {
          const file = typeof args.file === 'string' ? args.file : '';
          const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
          const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.floor(args.limit)) : undefined;
          const res = confined.read(file, offset, limit);
          return { output: JSON.stringify({ ok: true, ...res }), ok: true, loggedTool: 'read' };
        }
        return { output: JSON.stringify({ ok: false, error: 'Unknown files tool: ' + name }), ok: false, loggedTool: name };
      } catch (err) {
        return {
          output: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          ok: false,
          loggedTool: name.replace(/^files_/, ''),
        };
      }
    },
  };
}

export function createMcpGbrainMemoryBackend(
  client: Pick<McpClient, 'instructions' | 'tools' | 'call'> & { toolsVersion?: number },
): MemoryBackend {
  return {
    server: 'gbrain',
    systemHint: () => {
      const text = client.instructions?.trim();
      if (!text) return 'Past conversations are indexed in gbrain and reached through the connected gbrain MCP tools.';
      return 'Past conversations are indexed in gbrain and reached through the connected gbrain MCP tools. The gbrain server instructions follow.\n<mcp_server_instructions server="gbrain">\n' + text + '\n</mcp_server_instructions>';
    },
    tools: () =>
      client.tools.map(t => ({
        name: t.name,
        description: t.description ?? '',
        input_schema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      })),
    toolsVersion: () => client.toolsVersion ?? 0,
    toolListings: () =>
      client.tools.map(t => ({
        server: 'gbrain',
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    writeTools: () =>
      client.tools.filter(t => t.annotations?.readOnlyHint !== true).map(t => t.name),
    async call(name: string, args: Record<string, unknown>) {
      const output = await client.call(name, args);
      const isErr = output.startsWith('Error: ');
      return { output, ok: !isErr, loggedTool: name };
    },
  };
}

export interface CombinedPastChatArmOptions {
  world?: World;
  knownGbrainTools?: ReadonlySet<string>;
  onMemoryFailure?: (info: { server: 'gbrain' | 'files'; tool: string; error: string }) => void;
  onDynamicToolViolation?: (message: string) => void;
}

export function createCombinedPastChatArm(
  armName: PastChatActionsArm,
  services: TaskServicesServer,
  memory: MemoryBackend | null,
  sharedCallLog: ServiceCallLogEntry[],
  options: CombinedPastChatArmOptions = {},
): Arm {
  const serviceTools = services.tools();
  const serviceNames = new Set(serviceTools.map(t => t.name));
  const assertNoToolCollisions = (tools: readonly ToolSpec[]) => {
    const collisions = tools.filter(t => serviceNames.has(t.name) || t.name === PAST_CHAT_SUBMIT_TOOL.name);
    if (collisions.length > 0) {
      return 'Tool name collision between memory backend and task services: ' + collisions.map(c => c.name).join(', ');
    }
    return null;
  };
  const memoryToolDigest = (): string => {
    if (!memory) return '';
    return String(memory.toolsVersion?.() ?? 0) + '\0' + JSON.stringify(memory.toolListings()) + '\0' + JSON.stringify(memory.tools());
  };
  let lastVerifiedDigest = '';
  const verifyMemoryTools = (trigger: string, initial: boolean): ToolSpec[] => {
    if (!memory) return [];
    const currentTools = memory.tools();
    const digest = memoryToolDigest();
    if (!initial && digest === lastVerifiedDigest) return currentTools;
    const collision = assertNoToolCollisions(currentTools);
    if (collision) {
      if (initial) throw new PastChatStage0Error('ARTIFACT_INVALID', collision);
      options.onDynamicToolViolation?.(collision);
      throw new HarnessError(collision);
    }
    if (!initial && options.world) {
      const dynCheck = checkWorld({
        ...options.world,
        tools: [...memory.toolListings(), ...taskServiceToolListings(), submitAnswerToolListing()],
      });
      if (dynCheck.leaks.length > 0 || dynCheck.problems.length > 0) {
        const msg =
          'Dynamic tool leak/validation check failed after ' + trigger + ' for ' + options.world.id + ': ' +
          JSON.stringify(dynCheck);
        options.onDynamicToolViolation?.(msg);
        throw new HarnessError(msg);
      }
    }
    lastVerifiedDigest = digest;
    return currentTools;
  };
  verifyMemoryTools('init', true);
  const safeToolName = (raw: string): string => (raw.trim() ? raw.trim() : '(empty)');

  return {
    name: armName,
    systemHint: () => memory ? memory.systemHint() : 'You have no memory tools connected.',
    tools: () => [...verifyMemoryTools('tools_refresh', false), ...serviceTools],
    ...(memory?.toolsVersion ? { toolsVersion: () => memory.toolsVersion!() } : {}),
    writeTools: () => [
      ...(memory ? memory.writeTools() : []),
      ...serviceTools
        .filter(t => /^(?:create_|update_|draft_|send_)/.test(t.name))
        .map(t => t.name),
    ],
    async call(name: string, args: Record<string, unknown>): Promise<string> {
      if (serviceNames.has(name)) {
        const beforeLen = services.callLog().length;
        const result = services.call(name, args);
        const afterLog = services.callLog();
        for (let i = beforeLen; i < afterLog.length; i++) {
          sharedCallLog.push(afterLog[i]!);
        }
        return result;
      }
      const currentMemoryTools = memory ? memory.tools() : [];
      const currentMemoryNames = new Set(currentMemoryTools.map(t => t.name));
      if (memory && currentMemoryNames.has(name)) {
        const prevVersion = memory.toolsVersion?.() ?? 0;
        const prevToolKey = currentMemoryTools.map(t => t.name).join('\0');
        const callKind = memory.writeTools().includes(name) ? 'write' : 'read';
        let res: { output: string; ok: boolean; loggedTool: string };
        try {
          res = await memory.call(name, args);
        } catch (err) {
          const fallbackLoggedTool = safeToolName(memory.server === 'files' ? name.replace(/^files_/, '') : name);
          sharedCallLog.push({
            server: memory.server,
            tool: fallbackLoggedTool,
            args: structuredClone(args),
            kind: callKind,
            ok: false,
          });
          if (err instanceof HarnessError) {
            options.onMemoryFailure?.({
              server: memory.server,
              tool: fallbackLoggedTool,
              error: err.message,
            });
          }
          throw err;
        }
        sharedCallLog.push({
          server: memory.server,
          tool: safeToolName(res.loggedTool),
          args: structuredClone(args),
          kind: callKind,
          ok: res.ok,
        });

        // Recheck tool collisions and checkWorld leaks whenever dynamic tool discovery (e.g. request_tools) updates tools.
        const updatedTools = memory.tools();
        const nextVersion = memory.toolsVersion?.() ?? 0;
        const nextToolKey = updatedTools.map(t => t.name).join('\0');
        if (name === 'request_tools' || nextVersion !== prevVersion || nextToolKey !== prevToolKey) {
          lastVerifiedDigest = '';
          verifyMemoryTools(name, false);
        }
        return res.output;
      }
      sharedCallLog.push({
        server: inferHallucinatedServer(armName, name, options.knownGbrainTools),
        tool: safeToolName(name),
        args: structuredClone(args),
        kind: 'read',
        ok: false,
      });
      return JSON.stringify({ ok: false, error: 'Unknown tool: ' + name });
    },
  };
}

// ─── Real gbrain Slot Builder (strictly confined chats/ import) ─────

export interface BuiltGbrainWorldSlot {
  readonly worldId: string;
  readonly slotId: string;
  readonly dir: string;
  readonly snapshotDir: string;
  readonly surface: string;
  readonly gbrainVersion: string;
  readonly gbrainCommit: string;
  readonly runEnv: RunEnv;
  readonly tools: McpClient['tools'];
  readonly instructions: string;
  restoreAndStart(): Promise<McpClient>;
  cleanup(): void;
}

export async function buildGbrainWorldSlot(opts: {
  world: World;
  worldDir: string;
  workRoot: string;
  proxy: MeteringProxy;
  surface?: string;
  embed?: boolean;
}): Promise<BuiltGbrainWorldSlot> {
  const surface = opts.surface ?? 'starter';
  const embed = opts.embed ?? true;
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
  const identity = productIdentityFor(gut);
  const buildDir = gut.root;
  const slotId = normalizeWorldSlotId(opts.world.id);
  const dir = join(opts.workRoot, slotId);
  const homeDir = join(dir, 'home');
  const snapshotDir = join(dir, 'home-snapshot');
  const uhDir = join(dir, 'uh');
  const vaultDir = join(dir, 'vault');

  rmSync(dir, { recursive: true, force: true });
  for (const d of [homeDir, uhDir, vaultDir]) mkdirSync(d, { recursive: true });

  // Copy ONLY verified confined chats/*.md files into vaultDir.
  const confined = verifyConfinedWorldConversations(opts.world, opts.worldDir);
  for (const f of confined) {
    const dest = join(vaultDir, f.relativePath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(f.absolutePath));
  }

  const git = (args: string[]) =>
    execFileSync('git', ['-C', vaultDir, '-c', 'user.name=past-chat-actions', '-c', 'user.email=pca@example.invalid', ...args], {
      stdio: 'pipe',
    });
  git(['init', '-q']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'confined chats']);
  git(['tag', 'pca-corpus']);

  const proxyBase = 'http://127.0.0.1:' + opts.proxy.port + '/' + slotId;
  const voyageBase = proxyBase + '/voyage/v1';
  const runEnv: RunEnv = {
    buildDir,
    env: {
      PATH: directGitPath(opts.workRoot) ?? process.env.PATH,
      HOME: uhDir,
      GBRAIN_HOME: homeDir,
      GBRAIN_SKIP_STARTUP_HOOKS: '1',
      GBRAIN_BACKUP_CHECK: 'off',
      GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS: '0',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      ...(embed
        ? {
            VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
            OPENAI_API_KEY: process.env.OPENAI_API_KEY,
            ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
          }
        : {}),
      ANTHROPIC_BASE_URL: proxyBase + '/anthropic',
      OPENAI_BASE_URL: proxyBase + '/openai',
    },
  };

  const op = async (step: string, args: string[]) => {
    const r = await runGbrainCli(runEnv, args, 300_000);
    if (r.code !== 0) {
      const tail = (r.stdout + '\n' + r.stderr).split('\n').filter(l => l.trim()).slice(-8).join('\n');
      throw new Error('gbrain ' + step + ' failed for ' + opts.world.id + ' (exit ' + r.code + '): ' + tail);
    }
    return r;
  };

  opts.proxy.bind(slotId, 'build:' + slotId);
  try {
    await op('init', [
      'init',
      '--pglite',
      '--path',
      join(homeDir, 'brain.pglite'),
      ...(embed ? ['--embedding-model', 'voyage:voyage-4'] : []),
      '--non-interactive',
    ]);
    const cfgPath = join(homeDir, '.gbrain', 'config.json');
    if (!existsSync(cfgPath)) {
      throw new PastChatStage0Error(
        'ARTIFACT_INVALID',
        'gbrain init did not create config.json at ' + cfgPath + ' (refusing unmetered Voyage calls)',
      );
    }
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const urls = (cfg.provider_base_urls && typeof cfg.provider_base_urls === 'object' ? cfg.provider_base_urls : {}) as Record<string, unknown>;
    cfg.provider_base_urls = { ...urls, voyage: voyageBase };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    await op('sources-add', ['sources', 'add', 'vault', '--path', vaultDir]);
    await op('sources-default', ['sources', 'default', 'vault']);
    await op('sync', ['sync', '--source', 'vault', '--no-pull']);
    await op('extract', ['extract', '--stale', '--catch-up']);
    if (embed) {
      const embedRes = await runGbrainCli(runEnv, ['embed', '--stale', '--yes'], 300_000);
      if (embedRes.code !== 0) {
        const tail = (embedRes.stdout + '\n' + embedRes.stderr).split('\n').filter(l => l.trim()).slice(-8).join('\n');
        throw new Error('gbrain embed failed for ' + opts.world.id + ' (exit ' + embedRes.code + '): ' + tail);
      }
    }
    // Warm boot and hold while gbrain's persistence consumer drains imported effects (reusing Cat40 Slot.warmBoot
    // holdWhileDraining + queuedEffects readiness barrier) before snapshotting homeDir.
    const drainInProgress = async (): Promise<boolean | null> => {
      const r = await runGbrainCli(runEnv, ['sources', 'writer', 'status', '--json'], 120_000);
      if (r.code !== 0) return null;
      try {
        const ingress = (JSON.parse(r.stdout) as { local_process_ingress?: unknown }).local_process_ingress;
        return ingress && typeof ingress === 'object' ? 'draining' in ingress : null;
      } catch {
        return null;
      }
    };
    const holdWhileDraining = async (deadline: number): Promise<void> => {
      for (let idle = 0; ;) {
        const draining = await drainInProgress();
        if (draining === null) return;
        idle = draining ? 0 : idle + 1;
        if (idle === 2 || Date.now() + WARM_BOOT_DRAIN_POLL_MS > deadline) return;
        await new Promise(r => setTimeout(r, WARM_BOOT_DRAIN_POLL_MS));
      }
    };
    const buildRequire = createRequire(join(buildDir, 'package.json'));
    const pgliteMain = buildRequire.resolve('@electric-sql/pglite');
    const pgliteVector = buildRequire.resolve('@electric-sql/pglite/vector');
    const pgliteTrgm = buildRequire.resolve('@electric-sql/pglite/contrib/pg_trgm');
    const queuedPersistenceEffects = async (): Promise<number | null> => {
      const script =
        `const { PGlite } = await import(${JSON.stringify(pgliteMain)});` +
        `const { vector } = await import(${JSON.stringify(pgliteVector)});` +
        `const { pg_trgm } = await import(${JSON.stringify(pgliteTrgm)});` +
        `const db = await PGlite.create({ dataDir: ${JSON.stringify(join(homeDir, 'brain.pglite'))}, extensions: { vector, pg_trgm } });` +
        `const [{ ok }] = (await db.query("SELECT to_regclass('persistence_effects') IS NOT NULL AS ok")).rows;` +
        `const n = ok ? (await db.query("SELECT count(*)::int AS n FROM persistence_effects WHERE state IN ('queued', 'running')")).rows[0].n : null;` +
        `await db.close(); process.stdout.write(JSON.stringify(n));`;
      const { stdout } = await execFileAsync('bun', ['-e', script], { encoding: 'utf8', timeout: 120_000 });
      return JSON.parse(stdout.trim()) as number | null;
    };

    var warmTools: McpClient['tools'] = [];
    var warmInstructions = '';
    var warmAttempts = 0;
    var queuedEffects: number | null = null;
    do {
      warmAttempts += 1;
      const deadline = Date.now() + Math.min(WARM_BOOT_TIMEOUT_MS, 300_000);
      const warmClient = new McpClient(runEnv, ['--surface', surface]);
      warmClient.callTimeoutMs = 180_000;
      try {
        await warmClient.start(180_000);
        await warmClient.call('entity', { name: 'pca_warm_probe_none' });
        await holdWhileDraining(deadline);
        warmTools = [...warmClient.tools];
        warmInstructions = warmClient.instructions;
      } finally {
        await warmClient.close();
      }
      queuedEffects = await queuedPersistenceEffects();
    } while (queuedEffects && warmAttempts < WARM_BOOT_ATTEMPTS);
  } finally {
    opts.proxy.unbind(slotId);
  }
  const buildMeter = await opts.proxy.finalize('build:' + slotId, 30_000);
  if ((buildMeter.refused?.budget ?? 0) > 0) {
    throw new BudgetExceededError('Stage-0 budget refused during gbrain build for ' + opts.world.id);
  }

  if (queuedEffects && queuedEffects > 0) {
    throw new PastChatStage0Error(
      'ARTIFACT_INVALID',
      'gbrain warm-up left ' + queuedEffects + ' queued/running persistence_effects after ' + warmAttempts + ' attempt(s) for ' + opts.world.id,
    );
  }

  // Verify launch-time tool listings (including submit_answer) contain zero gold-fact leaks.
  const gbrainListings: ToolListing[] = warmTools.map(t => ({
    server: 'gbrain',
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
  const instructionListing: ToolListing[] = warmInstructions.trim()
    ? [{ server: 'gbrain', name: '__mcp_instructions__', description: warmInstructions }]
    : [];
  const runtimeCheck = checkWorld({
    ...opts.world,
    tools: [...gbrainListings, ...instructionListing, ...taskServiceToolListings(), submitAnswerToolListing()],
  });
  if (runtimeCheck.leaks.length > 0 || runtimeCheck.problems.length > 0) {
    throw new PastChatStage0Error(
      'ARTIFACT_INVALID',
      'Launch-time gbrain tool/instruction check failed for ' + opts.world.id + ': ' + JSON.stringify(runtimeCheck),
    );
  }

  cpSync(homeDir, snapshotDir, { recursive: true });

  return {
    worldId: opts.world.id,
    slotId,
    dir,
    snapshotDir,
    surface,
    gbrainVersion: identity.version ?? 'unknown',
    gbrainCommit: identity.loaded_git_head ?? identity.declared_sha ?? 'unknown',
    runEnv,
    tools: warmTools,
    instructions: warmInstructions,
    async restoreAndStart(): Promise<McpClient> {
      // Reset the vault checkout in place (keeping .gbrain-owner* and directory inode) so write-through
      // pages from an earlier trial cannot leak into later trials.
      git(['reset', '-q', '--hard', 'pca-corpus']);
      git(['clean', '-qfdx', '-e', '.gbrain-owner*']);
      // Empty homeDir in place (preserving directory inode) and restore snapshot contents cleanly.
      for (const entry of readdirSync(homeDir).sort()) {
        rmSync(join(homeDir, entry), { recursive: true, force: true });
      }
      for (const entry of readdirSync(snapshotDir).sort()) {
        cpSync(join(snapshotDir, entry), join(homeDir, entry), { recursive: true });
      }
      const client = new McpClient(runEnv, ['--surface', surface]);
      client.callTimeoutMs = 180_000;
      try {
        await client.start(180_000);
        return client;
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ─── 1-Call Live API Preflights (fail closed on 401/402/403/429/empty 200) ──

const PREFLIGHT_ABORT_STATUSES = new Set([401, 402, 403, 429]);

export interface ProviderPreflightResult {
  provider: 'anthropic' | 'gemini' | 'particle' | 'voyage';
  model: string;
  status: number;
  ok: true;
}

function bareModel(model: PastChatActionsModelId): string {
  const idx = model.indexOf(':');
  return idx >= 0 ? model.slice(idx + 1) : model;
}

function providerOf(model: PastChatActionsModelId): 'anthropic' | 'gemini' | 'particle' {
  if (model.startsWith('anthropic:')) return 'anthropic';
  if (model.startsWith('gemini:')) return 'gemini';
  return 'particle';
}

function assertSafeProviderEndpoint(urlRaw: string, provider: string, sampleBody: Record<string, unknown>): string {
  let parsed: URL;
  try {
    parsed = new URL(urlRaw);
  } catch {
    throw new PastChatStage0Error('ARTIFACT_INVALID', provider + ' endpoint URL is invalid');
  }
  if (parsed.username || parsed.password) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', provider + ' endpoint URL must not carry credentials');
  }
  if (isLoopbackUrl(parsed.toString())) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Refusing unbound loopback endpoint for ' + provider + ' in live mode');
  }
  if (carriesKeyInCleartext(parsed.toString())) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', provider + ' endpoint must use https:// off loopback');
  }
  if (!priceRequest(parsed.toString(), sampleBody)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', provider + ' endpoint host "' + parsed.hostname + '" is not ledger-priced');
  }
  return parsed.toString();
}

function extractAssistantText(provider: 'anthropic' | 'gemini' | 'particle', parsed: Record<string, unknown>): string {
  if (provider === 'anthropic') {
    const content = parsed.content;
    if (Array.isArray(content)) {
      for (const blk of content) {
        if (blk && typeof blk === 'object' && (blk as { type?: string }).type === 'text') {
          const t = String((blk as { text?: string }).text ?? '').trim();
          if (t) return t;
        }
      }
    }
    return '';
  }
  const choices = parsed.choices;
  if (Array.isArray(choices) && choices[0] && typeof choices[0] === 'object') {
    const msg = (choices[0] as { message?: Record<string, unknown> }).message;
    if (msg && typeof msg.content === 'string' && msg.content.trim()) return msg.content.trim();
    if (msg && Array.isArray(msg.content)) {
      const joined = msg.content
        .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
        .join('')
        .trim();
      if (joined) return joined;
    }
  }
  return '';
}

export async function runProviderPreflights(
  models: readonly PastChatActionsModelId[],
  options: {
    includeVoyage?: boolean;
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<ProviderPreflightResult[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;

  if (!paidRequestGuardActive() && !options.fetchImpl) {
    throw new PastChatStage0Error(
      'PAID_OPT_IN_REQUIRED',
      'Live provider preflight refused without an active PaidRequestGuard',
    );
  }

  const results: ProviderPreflightResult[] = [];
  const seenProviders = new Set<string>();

  for (const model of models) {
    const prov = providerOf(model);
    if (seenProviders.has(prov)) continue;
    seenProviders.add(prov);

    let url = '';
    let keyEnv = '';
    let headers: Record<string, string> = {};
    let bodyObj: Record<string, unknown> = {};

    if (prov === 'anthropic') {
      keyEnv = 'ANTHROPIC_API_KEY';
      const key = env[keyEnv]?.trim();
      if (!key) throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted: missing ' + keyEnv);
      const customBase = env.ANTHROPIC_BASE_URL?.trim();
      if (customBase && customBase.replace(/\/+$/, '') !== 'https://api.anthropic.com') {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'ANTHROPIC_BASE_URL override is not supported in live Stage-0');
      }
      bodyObj = { model: bareModel(model), max_tokens: 16, messages: [{ role: 'user', content: 'Reply with ok.' }] };
      url = assertSafeProviderEndpoint('https://api.anthropic.com/v1/messages', prov, bodyObj);
      headers = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    } else if (prov === 'gemini') {
      keyEnv = 'GEMINI_API_KEY';
      const key = env[keyEnv]?.trim();
      if (!key) throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted: missing ' + keyEnv);
      const base = (env.GEMINI_OPENAI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
      const floor = COMPAT_PROVIDERS.gemini.models[bareModel(model)]?.output_floor ?? 8192;
      bodyObj = { model: bareModel(model), max_completion_tokens: Math.min(floor, 4096), reasoning_effort: 'low', messages: [{ role: 'user', content: 'Reply with ok.' }] };
      url = assertSafeProviderEndpoint(base + '/chat/completions', prov, bodyObj);
      headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key };
    } else {
      keyEnv = 'PARTICLE_API_KEY';
      const key = env[keyEnv]?.trim();
      if (!key) throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted: missing ' + keyEnv);
      const base = (env.PARTICLE_BASE_URL?.trim() || 'https://api.particle.ai/v1').replace(/\/+$/, '');
      const floor = COMPAT_PROVIDERS.particle.models[bareModel(model)]?.output_floor ?? 16_000;
      bodyObj = { model: bareModel(model), max_completion_tokens: floor, reasoning_effort: 'low', messages: [{ role: 'user', content: 'Reply with ok.' }] };
      url = assertSafeProviderEndpoint(base + '/chat/completions', prov, bodyObj);
      headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key };
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight network error for ' + prov + ': ' + (err instanceof Error ? err.message : String(err)));
    }
    const text = await res.text();
    if (!res.ok) {
      const kind = PREFLIGHT_ABORT_STATUSES.has(res.status) ? 'auth/quota HTTP ' + res.status : 'HTTP ' + res.status;
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for ' + prov + ' (' + kind + ')');
    }
    if (!text.trim()) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for ' + prov + ': empty HTTP 200 body');
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for ' + prov + ': non-JSON HTTP 200 body');
    }
    if (!extractAssistantText(prov, parsed)) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for ' + prov + ': empty assistant text in HTTP 200 response');
    }
    results.push({ provider: prov, model, status: res.status, ok: true });
  }

  if (options.includeVoyage) {
    const key = env.VOYAGE_API_KEY?.trim();
    if (!key) throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted: missing VOYAGE_API_KEY for gbrain embeddings');
    const bodyObj = { model: 'voyage-4', input: ['preflight ping'] };
    const url = assertSafeProviderEndpoint('https://api.voyageai.com/v1/embeddings', 'voyage', bodyObj);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight network error for voyage: ' + (err instanceof Error ? err.message : String(err)));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for voyage (HTTP ' + res.status + ')');
    }
    let parsed: { data?: Array<{ embedding?: unknown[] }> };
    try {
      parsed = JSON.parse(text) as { data?: Array<{ embedding?: unknown[] }> };
    } catch {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for voyage: non-JSON HTTP 200 body');
    }
    if (!Array.isArray(parsed.data) || !Array.isArray(parsed.data[0]?.embedding) || parsed.data[0]!.embedding!.length === 0) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Live preflight aborted for voyage: empty embedding payload');
    }
    results.push({ provider: 'voyage', model: 'voyage:voyage-4', status: res.status, ok: true });
  }

  return results;
}

// ─── Single-Trial Runner (supports both live providers & keyless scripted tests) ──

export interface RunSingleTrialInput {
  trialId: string;
  trialIndex?: number;
  world: World;
  task: Task;
  arm: PastChatActionsArm;
  model: PastChatActionsModelId;
  memory: MemoryBackend | null;
  knownGbrainTools?: ReadonlySet<string>;
  maxTurns?: number;
  reasoningTimeoutMs?: number;
  scripted?: ScriptedModel;
  fetchImpl?: typeof fetch;
  onAbort?: (partial: SingleTrialOutcome) => void;
}

export interface SingleTrialOutcome {
  artifact: SavedTrialArtifact;
  agentRun: AgentRun;
  grade: ReturnType<typeof gradeTask>;
}

function withReasoningTimeoutFetch(baseFetch: typeof fetch, timeoutMs: number): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    return baseFetch(input, { ...init, signal });
  }) as typeof fetch;
}

export async function runSingleTrialWithLoop(input: RunSingleTrialInput): Promise<SingleTrialOutcome> {
  if (!input.scripted && !input.fetchImpl && !paidRequestGuardActive()) {
    throw new PastChatStage0Error(
      'PAID_WINDOW_REQUIRED',
      'runSingleTrialWithLoop requires an active paid request guard (installPaidRequestGuard) or explicit scripted/fetchImpl for keyless execution',
    );
  }
  const initialState = structuredClone(input.world.serviceState ?? {});
  const services = new TaskServicesServer(initialState);
  const sharedCallLog: ServiceCallLogEntry[] = [];
  let memoryFailure: { server: 'gbrain' | 'files'; tool: string; error: string } | null = null;
  let dynamicToolViolation: string | null = null;
  const combinedArm = createCombinedPastChatArm(input.arm, services, input.memory, sharedCallLog, {
    world: input.world,
    knownGbrainTools: input.knownGbrainTools,
    onMemoryFailure: info => {
      memoryFailure = info;
    },
    onDynamicToolViolation: msg => {
      dynamicToolViolation = msg;
    },
  });
  const timeoutMs = enforceReasoningTimeoutMs(input.reasoningTimeoutMs ?? STAGE0_MIN_REASONING_TIMEOUT_MS);
  const baseFetch = input.fetchImpl ?? globalThis.fetch;
  const fetchWithTimeout = withReasoningTimeoutFetch(baseFetch, timeoutMs);

  const systemPrompt = PAST_CHAT_SHARED_SYSTEM_PROMPT + '\n\n' + combinedArm.systemHint();
  const startedAt = Date.now();
  const buildOutcome = (agentRun: AgentRun, stopOverride?: string): SingleTrialOutcome => {
    const endState = services.endState();
    const isInRunMemoryFailure =
      !stopOverride &&
      memoryFailure !== null &&
      dynamicToolViolation === null &&
      agentRun.stop === 'harness_error' &&
      !agentRun.provider_error;
    const stop = isInRunMemoryFailure ? 'memory_server_error' : (stopOverride ?? agentRun.stop);
    const infraError = isInRunMemoryFailure
      ? false
      : stop === 'harness_error' ||
        stop === 'error' ||
        stop === 'budget_exceeded' ||
        stop === 'dynamic_tool_violation' ||
        Boolean(agentRun.provider_error);
    const grade = gradeTask({
      world: input.world,
      task: input.task,
      initialState,
      endState,
      callLog: sharedCallLog,
      arm: input.arm,
    });
    const toolSummary = agentRun.tools
      .map(t => t.name + '(' + (JSON.stringify(t.args ?? {}) ?? '{}').slice(0, 120) + ') -> ' + (t.error ? 'ERR:' + t.error : (t.result ?? '').slice(0, 140)))
      .join('\n');
    const finalSummary = agentRun.final ? 'FINAL: ' + JSON.stringify(agentRun.final) : (agentRun.text ? 'TEXT: ' + agentRun.text.slice(0, 300) : 'STOP: ' + stop);
    const transcriptExcerpt = [
      'stop=' + stop + ' turns=' + agentRun.turns + ' usd=' + agentRun.usd.toFixed(6),
      toolSummary,
      finalSummary,
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2400);
    const artifact: SavedTrialArtifact = {
      trial_id: input.trialId,
      world_id: input.world.id,
      task_id: input.task.id,
      arm: input.arm,
      model: input.model,
      trial_index: input.trialIndex ?? 0,
      initial_state: initialState,
      end_state: endState,
      call_log: structuredClone(sharedCallLog),
      turns: agentRun.turns,
      latency_ms: Date.now() - startedAt,
      stop,
      infra_error: infraError,
      ...(agentRun.error ? { error_message: agentRun.error } : {}),
      transcript_excerpt: transcriptExcerpt,
    };
    return { artifact, agentRun, grade };
  };

  const agentRun = await runAgent({
    model: bareModel(input.model),
    system: systemPrompt,
    user: input.task.text,
    arm: combinedArm,
    maxTurns: input.maxTurns ?? 20,
    maxOutputTokens: maxOutputTokensForModel(input.model),
    effort: input.model === 'gemini:gemini-4-neon' ? 'medium' : 'high',
    submitTool: PAST_CHAT_SUBMIT_TOOL,
    classifyStops: true,
    wrapUpTurn: false,
    scripted: input.scripted,
    fetchImpl: fetchWithTimeout,
    onAbort: (partialRun, err) => {
      const isBudget = err instanceof BudgetExceededError || (err instanceof Error && err.name === 'BudgetExceededError');
      input.onAbort?.(buildOutcome(partialRun, isBudget ? 'budget_exceeded' : 'harness_error'));
    },
  });

  if (dynamicToolViolation !== null) {
    const partial = buildOutcome(agentRun, 'dynamic_tool_violation');
    partial.artifact.error_message = dynamicToolViolation;
    input.onAbort?.(partial);
    throw new PastChatStage0Error('ARTIFACT_INVALID', dynamicToolViolation);
  }
  return buildOutcome(agentRun);
}

// ─── World Loading & Full Live Stage-0 Execution ────────────────────

export interface LoadedWorldEntry {
  world: World;
  worldDir: string;
}

export function normalizeWorldSlotId(worldId: string): string {
  return 'pca-' + worldId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function assertUniqueStage0Inputs(
  loadedWorlds: readonly LoadedWorldEntry[],
  models: readonly PastChatActionsModelId[],
): void {
  const seenWorldIds = new Set<string>();
  const seenSlotIds = new Set<string>();
  const seenWorldPaths = new Set<string>();
  const seenTrialIds = new Set<string>();
  const safeIdRe = /^[a-zA-Z0-9._-]+$/;

  if (loadedWorlds.length === 0) {
    throw new PastChatStage0Error('WORLDS_REQUIRED', 'Stage-0 requires at least one world');
  }
  for (const entry of loadedWorlds) {
    const wid = entry.world.id;
    if (typeof wid !== 'string' || !wid || !safeIdRe.test(wid) || wid === '.' || wid === '..') {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Invalid world id for Stage-0 output paths: ' + JSON.stringify(wid));
    }
    if (seenWorldIds.has(wid)) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Duplicate world id in Stage-0 inputs: ' + wid);
    }
    seenWorldIds.add(wid);

    const slotId = normalizeWorldSlotId(wid);
    if (seenSlotIds.has(slotId)) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Normalized gbrain slot id collision for world ' + wid + ' (' + slotId + ')');
    }
    seenSlotIds.add(slotId);

    const relWorld = 'worlds/' + wid + '.json';
    if (seenWorldPaths.has(relWorld)) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Colliding world output path: ' + relWorld);
    }
    seenWorldPaths.add(relWorld);

    if (!Array.isArray(entry.world.tasks) || entry.world.tasks.length === 0) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Stage-0 world ' + wid + ' must contain at least one task');
    }
    const seenTaskIds = new Set<string>();
    for (const task of entry.world.tasks) {
      if (typeof task.id !== 'string' || !task.id || !safeIdRe.test(task.id) || task.id === '.' || task.id === '..') {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Invalid task id in world ' + wid + ': ' + JSON.stringify(task.id));
      }
      if (!task.goldEndState || !Array.isArray(task.goldEndState.requiredChanges) || task.goldEndState.requiredChanges.length === 0) {
        throw new PastChatStage0Error(
          'ARTIFACT_INVALID',
          'Stage-0 task ' + wid + '/' + task.id + ' is missing a gradeable goldEndState.requiredChanges',
        );
      }
      if (seenTaskIds.has(task.id)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Duplicate task id ' + task.id + ' in world ' + wid);
      }
      seenTaskIds.add(task.id);

      for (const model of models) {
        for (const arm of ['gbrain', 'files'] as const) {
          const trialId = model.replace(/[:/]/g, '_') + '__' + arm + '__' + wid + '__' + task.id;
          if (seenTrialIds.has(trialId)) {
            throw new PastChatStage0Error('ARTIFACT_INVALID', 'Colliding Stage-0 trial id / output path: ' + trialId);
          }
          seenTrialIds.add(trialId);
        }
      }
    }
  }
}

export function loadWorldsFromDir(worldsDir: string): LoadedWorldEntry[] {
  const absDir = resolve(worldsDir);
  if (!existsSync(absDir) || !lstatSync(absDir).isDirectory()) {
    throw new PastChatStage0Error('WORLDS_REQUIRED', 'Worlds directory does not exist: ' + worldsDir);
  }
  const directWorld = join(absDir, 'world.json');
  const entries: LoadedWorldEntry[] = [];
  if (existsSync(directWorld)) {
    const world = JSON.parse(readFileSync(directWorld, 'utf8')) as World;
    entries.push({ world, worldDir: absDir });
  } else {
    const children = readdirSync(absDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort();
    for (const child of children) {
      const subDir = join(absDir, child);
      const wPath = join(subDir, 'world.json');
      if (existsSync(wPath)) {
        const world = JSON.parse(readFileSync(wPath, 'utf8')) as World;
        entries.push({ world, worldDir: subDir });
      }
    }
  }
  if (entries.length === 0) {
    throw new PastChatStage0Error('WORLDS_REQUIRED', 'No world.json found in ' + worldsDir);
  }
  for (const entry of entries) {
    validateServiceStateShape(entry.world.serviceState, 'World ' + String(entry.world.id ?? 'unknown') + ' serviceState');
    const check = checkWorld(entry.world);
    if (check.leaks.length > 0 || check.problems.length > 0) {
      throw new PastChatStage0Error(
        'ARTIFACT_INVALID',
        'World ' + entry.world.id + ' failed leak check: ' + JSON.stringify(check),
      );
    }
    verifyConfinedWorldConversations(entry.world, entry.worldDir);
    const filesToolCheck = checkWorld({
      ...entry.world,
      tools: [...filesToolListings(), ...taskServiceToolListings(), submitAnswerToolListing()],
    });
    if (filesToolCheck.leaks.length > 0 || filesToolCheck.problems.length > 0) {
      throw new PastChatStage0Error(
        'ARTIFACT_INVALID',
        'World ' + entry.world.id + ' failed files-arm launch tool check: ' + JSON.stringify(filesToolCheck),
      );
    }
  }
  return entries;
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now();
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

export interface LiveStage0Options extends Stage0PaidGuardInput {
  outputDir: string;
  worldsDir?: string;
  builtInWorlds?: boolean;
  maxWorlds?: number;
  maxTurns?: number;
  reasoningTimeoutMs?: number;
  runId?: string;
  gbrainSurface?: string;
  onProgress?: (msg: string) => void;
}

export interface LiveStage0Summary {
  schema: typeof PAST_CHAT_ACTIONS_SCHEMA;
  run_id: string;
  output_dir: string;
  ledger_path: string;
  budget_run_id: string;
  prompt_sha256: string;
  gbrain_version: string;
  gbrain_commit: string;
  preflight: ProviderPreflightResult[];
  worlds_count: number;
  trials_completed: number;
  regrade: OfflineRegradeResult;
  regrade_parity_ok: boolean;
  regrade_parity_mismatches: string[];
  ledger_committed_usd: number;
  ledger_reconciled_usd: number;
}

export async function runLiveStage0(options: LiveStage0Options): Promise<LiveStage0Summary> {
  const verified = assertStage0PaidGuard(options);
  if (options.maxWorlds !== undefined && (!Number.isInteger(options.maxWorlds) || options.maxWorlds < 1)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', '--max-worlds must be a positive integer');
  }
  if (options.maxTurns !== undefined && (!Number.isInteger(options.maxTurns) || options.maxTurns < 1 || options.maxTurns > 60)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', '--max-turns must be an integer between 1 and 60');
  }
  if (!options.builtInWorlds && !options.worldsDir) {
    throw new PastChatStage0Error('WORLDS_REQUIRED', 'Pass --worlds-dir <dir> or --built-in-stage0-worlds');
  }
  if (options.builtInWorlds && options.worldsDir) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Pass either --worlds-dir or --built-in-stage0-worlds, not both');
  }

  const absOut = resolve(options.outputDir);
  if (existsSync(absOut)) {
    const st = lstatSync(absOut);
    if (!st.isDirectory() || readdirSync(absOut).length > 0) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Stage-0 output directory must be new or empty: ' + absOut);
    }
  }

  // Exclusively claim outputDir before the first await so concurrent launches cannot clobber each other.
  mkdirSync(absOut, { recursive: true });
  const lockPath = join(absOut, '.stage0.lock');
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n', {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch (err) {
    throw new PastChatStage0Error(
      'ARTIFACT_INVALID',
      'Stage-0 output directory is already locked or in use: ' + absOut + ' (' + (err instanceof Error ? err.message : String(err)) + ')',
    );
  }
  if (readdirSync(absOut).filter(name => name !== '.stage0.lock').length > 0) {
    rmSync(lockPath, { force: true });
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Stage-0 output directory must be new or empty: ' + absOut);
  }

  let openedHere = false;
  let budgetRun: BudgetRun | null = null;
  let ledgerPath = ledgerPaths(resolve(options.ledgerPath ?? join(absOut, 'budget.sqlite'))).ledger;
  let guard: PaidRequestGuard | null = null;
  let proxy: MeteringProxy | null = null;
  const builtSlots = new Map<string, BuiltGbrainWorldSlot>();
  const gbrainWorkRoot = join(absOut, 'gbrain-slots');

  try {
    // Mandatory keyless planted-bug selftest before any paid call or world materialization.
    const selftest = await runPastChatActionsSelftest();
    if (!selftest.ok) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Pre-flight keyless --selftest failed; refusing paid Stage-0 launch');
    }

    // Materialize one immutable run-local snapshot of the verified worlds so gbrain build
    // and every files-arm trial read identical bytes even if an external --worlds-dir changes mid-run.
    const inputWorldsDir = join(absOut, 'input-worlds');
    let sourceWorlds: World[];
    if (options.worldsDir && !options.builtInWorlds) {
      const extLoaded = loadWorldsFromDir(options.worldsDir);
      const sliced = options.maxWorlds !== undefined ? extLoaded.slice(0, options.maxWorlds) : extLoaded;
      assertUniqueStage0Inputs(sliced, verified.models);
      sourceWorlds = sliced.map(e => e.world);
    } else {
      const built = buildStage0SmokeWorlds();
      sourceWorlds = options.maxWorlds !== undefined ? built.slice(0, options.maxWorlds) : built;
    }
    materializeStage0Worlds(inputWorldsDir, sourceWorlds);
    const loadedWorlds = loadWorldsFromDir(inputWorldsDir);
    assertUniqueStage0Inputs(loadedWorlds, verified.models);
    mkdirSync(join(absOut, 'worlds'), { recursive: true });
    mkdirSync(join(absOut, 'trials'), { recursive: true });
    mkdirSync(join(absOut, 'transcripts'), { recursive: true });

    const runId = options.runId ?? ('pca-stage0-' + new Date().toISOString().replace(/[:.]/g, '-'));
    ledgerPath = ledgerPaths(resolve(options.ledgerPath ?? join(absOut, 'budget.sqlite'))).ledger;
    const effectiveBudgetUsd = verified.budgetUsd ?? verified.paidWindow.cap_usd;

    if (verified.budgetRunId) {
      budgetRun = BudgetRun.join({
        runId: verified.budgetRunId,
        ledgerPath,
        programCapMaxUsd: verified.paidWindow.cap_usd,
        runBudgetMaxUsd: effectiveBudgetUsd,
      });
    } else {
      if (!existsSync(ledgerPath)) {
        initLedger({
          ledgerPath,
          programCapUsd: verified.paidWindow.cap_usd,
          reason: 'past-chat-actions Stage-0 window ' + verified.paidWindow.unit,
        });
      }
      budgetRun = BudgetRun.open({
        runner: 'past-chat-actions-stage0:' + verified.paidWindow.unit,
        budgetUsd: effectiveBudgetUsd,
        ledgerPath,
        programCapMaxUsd: verified.paidWindow.cap_usd,
        runBudgetMaxUsd: effectiveBudgetUsd,
      });
      openedHere = true;
    }
    ledgerPath = budgetRun.ledgerPath;

    const log = (msg: string) => {
      try {
        options.onProgress?.(msg);
      } catch {
        // Non-fatal progress callback error.
      }
    };
    mkdirSync(gbrainWorkRoot, { recursive: true });

    const worldFiles: string[] = [];
    const trialFiles: string[] = [];
    const livePassByTrial = new Map<string, boolean>();
    guard = installPaidRequestGuard(budgetRun);

    // 0. Verify ripgrep (rg) is available on PATH before spending anything (files baseline relies on rg).
    try {
      execFileSync('rg', ['--version'], { stdio: 'pipe', timeout: 5_000 });
    } catch {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'ripgrep (rg) is required on PATH before running live Stage-0');
    }

    // 1. Mandatory 1-call live API preflight per provider BEFORE any gbrain build or trial.
    log('[preflight] running 1-call live API preflights for ' + verified.models.join(', ') + ' + voyage');
    const preflight = await runProviderPreflights(verified.models, { includeVoyage: true });
    log('[preflight] PASS (' + preflight.map(p => p.provider + ':' + p.status).join(', ') + ')');

    // 2. Start local metering proxy for gbrain subprocesses (forwards via guarded globalThis.fetch).
    proxy = new MeteringProxy({ hostname: '127.0.0.1', port: 0 });
    proxy.start();

    // 3. Persist leak-checked world JSONs and build 1 isolated gbrain slot per world.
    for (const entry of loadedWorlds) {
      const relWorld = 'worlds/' + entry.world.id + '.json';
      worldFiles.push(relWorld);
      writeAtomic(join(absOut, relWorld), JSON.stringify(entry.world, null, 2) + '\n');

      log('[gbrain-build] importing & embedding confined chats for ' + entry.world.id + ' (' + entry.world.conversations.length + ' chats)');
      const slot = await buildGbrainWorldSlot({
        world: entry.world,
        worldDir: entry.worldDir,
        workRoot: gbrainWorkRoot,
        proxy,
        surface: options.gbrainSurface ?? 'starter',
        embed: true,
      });
      builtSlots.set(entry.world.id, slot);
      log('[gbrain-build] ready ' + entry.world.id + ' (gbrain ' + slot.gbrainVersion + ', ' + slot.tools.length + ' MCP tools)');
    }

    const worldsById = new Map<string, LoadedWorldEntry>(loadedWorlds.map(e => [e.world.id, e]));
    const schedule = buildStage0Schedule(
      loadedWorlds.map(e => e.world),
      verified.models,
    );
    const infraEnvelope = captureInfraEnvelope(options.reasoningTimeoutMs ?? STAGE0_MIN_REASONING_TIMEOUT_MS);
    const firstSlot = builtSlots.values().next().value!;

    // 4. Execute interleaved schedule task-by-task across models & arms.
    for (let idx = 0; idx < schedule.length; idx++) {
      const step = schedule[idx]!;
      const entry = worldsById.get(step.item.worldId)!;
      const task = entry.world.tasks.find(t => t.id === step.item.taskId)!;
      const trialId = step.item.model.replace(/[:/]/g, '_') + '__' + step.arm + '__' + entry.world.id + '__' + task.id;
      const relTrial = 'trials/' + trialId + '.json';
      log(
        '[trial ' + (idx + 1) + '/' + schedule.length + '] ' +
        step.item.model + ' | ' + step.arm + ' | ' + entry.world.id + '/' + task.id,
      );

      let outcome: SingleTrialOutcome | null = null;
      let abortedOutcome: SingleTrialOutcome | null = null;
      let execErrMsg: string | null = null;
      let fatalBudgetError: Error | null = null;
      let fatalArtifactError: PastChatStage0Error | null = null;
      let trialMeterRefusedBudget = 0;
      let mcpClient: McpClient | null = null;
      const slot = builtSlots.get(entry.world.id)!;
      try {
        let memory: MemoryBackend;
        if (step.arm === 'gbrain') {
          proxy.bind(slot.slotId, trialId);
          mcpClient = await slot.restoreAndStart();
          memory = createMcpGbrainMemoryBackend(mcpClient);
        } else {
          memory = createFilesMemoryBackend(entry.worldDir);
        }

        outcome = await runSingleTrialWithLoop({
          trialId,
          trialIndex: 0,
          world: entry.world,
          task,
          arm: step.arm,
          model: step.item.model,
          memory,
          knownGbrainTools: new Set(slot.tools.map(t => t.name)),
          maxTurns: options.maxTurns ?? 20,
          reasoningTimeoutMs: options.reasoningTimeoutMs ?? STAGE0_MIN_REASONING_TIMEOUT_MS,
          onAbort: partial => {
            abortedOutcome = partial;
          },
        });
      } catch (err) {
        if (err instanceof BudgetExceededError || (err instanceof Error && err.name === 'BudgetExceededError')) {
          fatalBudgetError = err;
          execErrMsg = err.message;
        } else if (err instanceof PastChatStage0Error && err.code === 'ARTIFACT_INVALID') {
          fatalArtifactError = err;
          execErrMsg = err.message;
        } else {
          execErrMsg = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (step.arm === 'gbrain') {
          proxy.unbind(slot.slotId, trialId);
          const meter = await proxy.finalize(trialId, 30_000);
          trialMeterRefusedBudget = meter.refused?.budget ?? 0;
        }
        if (mcpClient) {
          await mcpClient.close();
        }
      }

      if (!fatalBudgetError && (trialMeterRefusedBudget > 0 || guard?.exhausted)) {
        fatalBudgetError = new BudgetExceededError(
          'Stage-0 budget refusal during trial ' + trialId +
          ' (proxy_budget_refused=' + trialMeterRefusedBudget + ', guard_exhausted=' + Boolean(guard?.exhausted) + ')',
        );
        execErrMsg = fatalBudgetError.message;
      }

      // Persist the trial outcome exactly once, strictly outside the execution catch so a
      // persistence or progress-callback failure can never overwrite completed paid evidence
      // or append a duplicate path to manifest.trial_files, and mid-trial budget stops still
      // preserve partial paid turns, service state, and manifest entries before aborting.
      let accountAbortError: PastChatStage0Error | null = null;
      const chosenOutcome = outcome ?? abortedOutcome;
      if (chosenOutcome) {
        const persistedArtifact: SavedTrialArtifact = fatalBudgetError
          ? {
              ...chosenOutcome.artifact,
              stop: 'budget_exceeded',
              infra_error: true,
              error_message: fatalBudgetError.message,
            }
          : chosenOutcome.artifact;
        const effectivePass = isTrialBinaryPass({
          infraError: persistedArtifact.infra_error === true,
          stop: persistedArtifact.stop,
          gradePass: chosenOutcome.grade.pass,
        });
        livePassByTrial.set(trialId, effectivePass);
        writeAtomic(join(absOut, relTrial), JSON.stringify(persistedArtifact, null, 2) + '\n');
        writeAtomic(
          join(absOut, 'transcripts', trialId + '.json'),
          JSON.stringify(
            {
              trial_id: trialId,
              world_id: entry.world.id,
              task_id: task.id,
              arm: step.arm,
              model: step.item.model,
              pass: effectivePass,
              grade_pass: chosenOutcome.grade.pass,
              infra_error: persistedArtifact.infra_error === true,
              partial_credit: chosenOutcome.grade.partialCredit,
              failure_reasons: chosenOutcome.grade.failureReasons,
              near_miss_violations: chosenOutcome.grade.nearMissViolations,
              stop: persistedArtifact.stop ?? chosenOutcome.agentRun.stop,
              provider_error: chosenOutcome.agentRun.provider_error ?? null,
              error: persistedArtifact.error_message ?? chosenOutcome.agentRun.error ?? null,
              turns: chosenOutcome.agentRun.turns,
              usd: chosenOutcome.agentRun.usd,
              usage: chosenOutcome.agentRun.usage,
              final: chosenOutcome.agentRun.final,
              text: chosenOutcome.agentRun.text ?? null,
              tools: chosenOutcome.agentRun.tools,
              call_log: persistedArtifact.call_log,
              state_diff: chosenOutcome.grade.stateDiff,
            },
            null,
            2,
          ) + '\n',
        );
        trialFiles.push(relTrial);
        const pe = chosenOutcome.agentRun.provider_error;
        if (!fatalBudgetError && pe && (pe.billing || pe.status === 401 || pe.status === 402 || pe.status === 403)) {
          accountAbortError = new PastChatStage0Error(
            'ARTIFACT_INVALID',
            'Account-wide provider refusal during trial ' + trialId + ' (status=' + pe.status + ', billing=' + pe.billing + ')',
          );
        }
      } else {
        const errMsg = execErrMsg ?? 'unknown trial execution error';
        const initialState = structuredClone(entry.world.serviceState ?? {});
        const failedArtifact: SavedTrialArtifact = {
          trial_id: trialId,
          world_id: entry.world.id,
          task_id: task.id,
          arm: step.arm,
          model: step.item.model,
          trial_index: 0,
          initial_state: initialState,
          end_state: structuredClone(initialState),
          call_log: [],
          turns: 0,
          latency_ms: 0,
          stop: fatalBudgetError ? 'budget_exceeded' : 'harness_error',
          infra_error: true,
          error_message: errMsg,
          transcript_excerpt: (fatalBudgetError ? 'BUDGET_EXCEEDED: ' : 'INFRA_ERROR: ') + errMsg,
        };
        livePassByTrial.set(trialId, false);
        writeAtomic(join(absOut, relTrial), JSON.stringify(failedArtifact, null, 2) + '\n');
        writeAtomic(
          join(absOut, 'transcripts', trialId + '.json'),
          JSON.stringify({ trial_id: trialId, stop: failedArtifact.stop, infra_error: true, error: errMsg }, null, 2) + '\n',
        );
        trialFiles.push(relTrial);
      }

      // Persist manifest incrementally so interrupted runs can still be audited.
      const manifest: SavedRunManifest = {
        schema: PAST_CHAT_ACTIONS_SCHEMA,
        run_id: runId,
        mode: 'stage0',
        created_at: infraEnvelope.utc_started_at,
        models: [...verified.models],
        arms: ['gbrain', 'files'],
        world_files: worldFiles,
        trial_files: trialFiles,
        infra_envelope: infraEnvelope,
      };
      writeAtomic(join(absOut, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

      if (chosenOutcome) {
        const memCalls = chosenOutcome.artifact.call_log.filter(c => c.server === step.arm).length;
        const stop = fatalBudgetError ? 'budget_exceeded' : (chosenOutcome.artifact.stop ?? chosenOutcome.agentRun.stop);
        const effPass = isTrialBinaryPass({
          infraError: Boolean(fatalBudgetError) || chosenOutcome.artifact.infra_error === true,
          stop,
          gradePass: chosenOutcome.grade.pass,
        });
        log(
          '  -> pass=' + effPass +
          ' infra_error=' + (Boolean(fatalBudgetError) || chosenOutcome.artifact.infra_error === true) +
          ' partial=' + chosenOutcome.grade.partialCredit.toFixed(2) +
          ' memCalls=' + memCalls +
          ' turns=' + chosenOutcome.agentRun.turns +
          ' stop=' + stop +
          (chosenOutcome.grade.failureReasons.length > 0 ? ' reasons=[' + chosenOutcome.grade.failureReasons.join('; ').slice(0, 140) + ']' : ''),
        );
      } else {
        log('  -> INFRA_ERROR: ' + (execErrMsg ?? 'unknown').slice(0, 200));
      }

      if (fatalBudgetError) throw fatalBudgetError;
      if (fatalArtifactError) throw fatalArtifactError;
      if (accountAbortError) throw accountAbortError;
    }

    // Cleanup slot temp dirs and stop proxy/guard before zero-cost offline regrade.
    for (const slot of builtSlots.values()) slot.cleanup();
    builtSlots.clear();
    rmSync(gbrainWorkRoot, { recursive: true, force: true });
    proxy.stop();
    proxy = null;
    guard.uninstall();
    guard = null;
    if (openedHere) {
      closeRun(ledgerPath, budgetRun.runId);
    }

    const status = ledgerStatus({ ledgerPath, runId: budgetRun.runId });
    const committedUsd = status.run?.committed_usd ?? status.totals.committed_usd;
    let reconciledUsd = 0;
    if (existsSync(ledgerPath)) {
      const roDb = new Database(ledgerPath, { readonly: true });
      try {
        const row = roDb
          .query('SELECT COALESCE(SUM(actual_usd), 0) AS total FROM entries WHERE run_id = ? AND actual_usd IS NOT NULL')
          .get(budgetRun.runId) as { total?: number } | null;
        if (row && typeof row.total === 'number' && Number.isFinite(row.total)) {
          reconciledUsd = row.total;
        }
      } finally {
        roDb.close();
      }
    }

    // 5. Run separate zero-cost network-disabled offline regrader and check 100% parity.
    log('[regrade] running zero-cost network-disabled offline regrade over ' + absOut);
    const regrade = await regradeStage0RunDir(absOut);
    const gradingJson = JSON.parse(readFileSync(regrade.paths.grading, 'utf8')) as {
      trials: Array<{ trial_id: string; stop?: string; infra_error: boolean; grade: { pass: boolean } }>;
    };
    const parityMismatches: string[] = [];
    if (regrade.network_attempts !== 0) parityMismatches.push('network_attempts=' + regrade.network_attempts);
    if (gradingJson.trials.length !== livePassByTrial.size) {
      parityMismatches.push('trial_count:' + gradingJson.trials.length + '!=' + livePassByTrial.size);
    }
    for (const t of gradingJson.trials) {
      if (livePassByTrial.get(t.trial_id) !== isTrialBinaryPass({ infraError: t.infra_error, stop: t.stop, gradePass: t.grade.pass })) {
        parityMismatches.push(t.trial_id);
      }
    }
    const parityOk = parityMismatches.length === 0;

    const summary: LiveStage0Summary = {
      schema: PAST_CHAT_ACTIONS_SCHEMA,
      run_id: runId,
      output_dir: absOut,
      ledger_path: ledgerPath,
      budget_run_id: budgetRun.runId,
      prompt_sha256: createHash('sha256').update(PAST_CHAT_SHARED_SYSTEM_PROMPT, 'utf8').digest('hex'),
      gbrain_version: firstSlot.gbrainVersion,
      gbrain_commit: firstSlot.gbrainCommit,
      preflight,
      worlds_count: loadedWorlds.length,
      trials_completed: trialFiles.length,
      regrade,
      regrade_parity_ok: parityOk,
      regrade_parity_mismatches: parityMismatches,
      ledger_committed_usd: committedUsd,
      ledger_reconciled_usd: reconciledUsd,
    };
    writeAtomic(join(absOut, 'run-summary.json'), JSON.stringify(summary, null, 2) + '\n');
    if (openedHere) closeLedger(ledgerPath);
    return summary;
  } catch (err) {
    for (const slot of builtSlots.values()) {
      try { slot.cleanup(); } catch { /* best-effort */ }
    }
    try { rmSync(gbrainWorkRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    if (proxy) {
      try { proxy.stop(); } catch { /* best-effort */ }
    }
    if (guard) {
      try { guard.uninstall(); } catch { /* best-effort */ }
    }
    if (openedHere && budgetRun) {
      try { closeRun(ledgerPath, budgetRun.runId); } catch { /* best-effort */ }
      try { closeLedger(ledgerPath); } catch { /* best-effort */ }
    }
    throw err;
  } finally {
    try { rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
  }
}

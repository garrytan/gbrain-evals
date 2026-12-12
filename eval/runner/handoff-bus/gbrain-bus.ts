/**
 * Real gbrain v0.60.829.0 in-process multi-agent handoff bus backed by cloned PGLite databases.
 *
 * Uses gbrain's real PGLiteEngine, schema initialization, OPERATION_MANIFEST tool definitions,
 * and MCP dispatchToolCall (including real optimistic revision checks: revision_required and
 * revision_conflict on put_page / edit_page, plus remember / recall facts and hybrid/FTS search).
 *
 * Keyless mode uses deterministic hash embeddings and disables the reranker so zero external
 * network requests can ever occur.
 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Arm } from '../cat40/loop.ts';
import { gbrainSpecFrom, importGbrain, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { hashEmbed } from '../memory-qa/run-systems.ts';
import { mcpToolArm, type McpTool, type McpToolResult } from '../systems/mcp-tools.ts';
import { estimateTextTokens } from './scorer.ts';
import type { SeedPage } from './types.ts';

export const WRITER_GBRAIN_TOOLS = [
  'put_page',
  'edit_page',
  'remember',
  'add_timeline_entry',
  'get_page',
  'list_pages',
  'search',
  'query',
  'recall',
] as const;

export const READER_GBRAIN_TOOLS = [
  'get_page',
  'list_pages',
  'search',
  'query',
  'recall',
  'context_pack',
  'delta',
] as const;

const WRITE_TOOL_SET = new Set<string>(['put_page', 'edit_page', 'append_page', 'remember', 'add_timeline_entry']);
const READ_TOOL_SET = new Set<string>(['get_page', 'list_pages', 'search', 'query', 'recall', 'context_pack', 'delta']);
const ALL_BUS_TOOLS = [...new Set<string>([...WRITER_GBRAIN_TOOLS, ...READER_GBRAIN_TOOLS])];
const SILENT_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

interface LoadedGbrainModules {
  PGLiteEngine: new () => {
    connect(opts: { database_path: string }): Promise<void>;
    initSchema(): Promise<void>;
    setConfig(key: string, value: string): Promise<void>;
    disconnect(): Promise<void>;
  };
  configureGateway: (c: Record<string, unknown>) => void;
  setEmbedTransport: (fn: unknown) => void;
  dispatchToolCall: (
    engine: unknown,
    name: string,
    params: Record<string, unknown>,
    opts: Record<string, unknown>,
  ) => Promise<McpToolResult>;
  toolsByName: Map<string, McpTool>;
  frameBytes: number;
  embedding: { model: string; dimensions: number };
  identity: { version: string; commit: string };
}

export interface BusCallLogEntry {
  agentLabel: string;
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  revisionConflict: boolean;
  resultTokens: number;
  errorText?: string;
}

export interface BusPageSnapshot {
  slug: string;
  agentLabel: string;
  role: 'seed' | 'writer';
  tool: string;
  body: string;
  revision?: string;
}

export interface StageBusStats {
  writeCalls: number;
  readCalls: number;
  readerReadCalls: number;
  revisionConflicts: number;
  readerResultTokens: number;
  callLog: BusCallLogEntry[];
}

export interface BusArm extends Arm {
  /** Exact per-arm bus counters and callLog isolated from concurrent stages and audit checkpoints. */
  stageStats(): StageBusStats;
}

export interface TaskGbrainBus {
  readonly taskId: string;
  readonly dbPath: string;
  readonly gbrainVersion: string;
  readonly gbrainCommit: string;
  writerArm(agentLabel: string): Promise<BusArm>;
  readerArm(agentLabel: string): Promise<BusArm>;
  callRaw(agentLabel: string, toolName: string, args: Record<string, unknown>): Promise<McpToolResult>;
  pageHistory(slug: string): BusPageSnapshot[];
  stats(): StageBusStats;
  close(): Promise<void>;
}

/**
 * Manages a single lazily-initialized template PGLite database on real gbrain v0.60.829.0
 * and clones it cleanly for each isolated task bus.
 */
export class GbrainBusPool {
  private readonly embedMode: 'hash' | 'real';
  private readonly gbrainSpec?: GbrainUnderTest;
  private modulesPromise: Promise<LoadedGbrainModules> | null = null;
  private templateRoot: string | null = null;
  private templateDbPath: string | null = null;
  private templateInitPromise: Promise<string> | null = null;
  private activeDirs = new Set<string>();

  constructor(opts: { embed?: 'hash' | 'real'; gbrain?: GbrainUnderTest } = {}) {
    this.embedMode = opts.embed ?? 'hash';
    this.gbrainSpec = opts.gbrain;
  }

  private async loadModules(): Promise<LoadedGbrainModules> {
    if (this.modulesPromise) return this.modulesPromise;
    this.modulesPromise = (async () => {
      const gut = this.gbrainSpec ?? resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
      const load = <T>(rel: string) => importGbrain<T>(gut, rel);
      const [defaults, gateway, pg, disp, defs, manifest, srv] = await Promise.all([
        load<{ DEFAULT_EMBEDDING_MODEL: string; DEFAULT_EMBEDDING_DIMENSIONS: number }>('src/core/ai/defaults.ts'),
        load<{ configureGateway: (c: Record<string, unknown>) => void; __setEmbedTransportForTests: (fn: unknown) => void }>('src/core/ai/gateway.ts'),
        load<{ PGLiteEngine: LoadedGbrainModules['PGLiteEngine'] }>('src/core/pglite-engine.ts'),
        load<{ dispatchToolCall: LoadedGbrainModules['dispatchToolCall'] }>('src/mcp/dispatch.ts'),
        load<{ buildToolDefs: (ops: unknown[], o?: { strictParams?: boolean }) => McpTool[] }>('src/mcp/tool-defs.ts'),
        load<{ OPERATION_MANIFEST: Array<{ name: string }> }>('src/core/operation-manifest.generated.ts'),
        load<{ MCP_STDIO_MAX_MESSAGE_BYTES: number }>('src/mcp/server.ts'),
      ]);

      const embedding = {
        model: defaults.DEFAULT_EMBEDDING_MODEL,
        dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS,
      };
      if (this.embedMode === 'hash') {
        gateway.__setEmbedTransportForTests(async (p: { values: string[] }) => ({
          embeddings: p.values.map(v => hashEmbed(v, embedding.dimensions)),
          values: p.values,
          warnings: [],
          usage: { tokens: 0 },
        }));
        const keyEnv = embedding.model.split(':')[0]!.toUpperCase() + '_API_KEY';
        const keylessEnv: Record<string, string> = {};
        for (const name of [keyEnv, 'VOYAGE_API_KEY', 'OPENAI_API_KEY']) {
          keylessEnv[name] = 'hash-only';
        }
        gateway.configureGateway({
          embedding_model: embedding.model,
          embedding_dimensions: embedding.dimensions,
          env: keylessEnv,
        });
      } else {
        gateway.__setEmbedTransportForTests(null);
        gateway.configureGateway({
          embedding_model: embedding.model,
          embedding_dimensions: embedding.dimensions,
          env: process.env,
        });
      }

      const built = defs.buildToolDefs(
        manifest.OPERATION_MANIFEST.filter(o => ALL_BUS_TOOLS.includes(o.name)),
        { strictParams: false },
      );
      const toolsByName = new Map(built.map(t => [t.name, t]));
      const id = productIdentityFor(gut);
      return {
        PGLiteEngine: pg.PGLiteEngine,
        configureGateway: gateway.configureGateway,
        setEmbedTransport: gateway.__setEmbedTransportForTests,
        dispatchToolCall: disp.dispatchToolCall,
        toolsByName,
        frameBytes: srv.MCP_STDIO_MAX_MESSAGE_BYTES,
        embedding,
        identity: {
          version: id.version ?? 'unknown',
          commit: id.loaded_git_head ?? id.declared_sha ?? 'unknown',
        },
      };
    })();
    return this.modulesPromise;
  }

  private async ensureTemplateDb(): Promise<string> {
    if (this.templateInitPromise) return this.templateInitPromise;
    this.templateInitPromise = (async () => {
      const m = await this.loadModules();
      this.templateRoot = mkdtempSync(join(tmpdir(), 'gbrain-handoff-tpl-'));
      this.templateDbPath = join(this.templateRoot, 'template.pglite');
      const engine = new m.PGLiteEngine();
      try {
        await engine.connect({ database_path: this.templateDbPath });
        await engine.initSchema();
        await engine.setConfig('facts.default_visibility', 'world');
        if (this.embedMode === 'hash') {
          await engine.setConfig('search.reranker.enabled', 'false');
        }
      } finally {
        await engine.disconnect().catch(() => {});
      }
      return this.templateDbPath;
    })();
    return this.templateInitPromise;
  }

  async gbrainIdentity(): Promise<{ version: string; commit: string }> {
    const m = await this.loadModules();
    return m.identity;
  }

  async openTaskBus(taskId: string, seedPages: readonly SeedPage[] = []): Promise<TaskGbrainBus> {
    const [m, templatePath] = await Promise.all([this.loadModules(), this.ensureTemplateDb()]);
    const taskDir = mkdtempSync(join(tmpdir(), 'gbrain-handoff-' + taskId + '-'));
    this.activeDirs.add(taskDir);
    const dbPath = join(taskDir, 'brain.pglite');
    cpSync(templatePath, dbPath, { recursive: true });

    const engine = new m.PGLiteEngine();
    await engine.connect({ database_path: dbPath });

    let writeCalls = 0;
    let readCalls = 0;
    let readerReadCalls = 0;
    let revisionConflicts = 0;
    let readerResultTokens = 0;
    const callLog: BusCallLogEntry[] = [];
    const pageSnapshots = new Map<string, BusPageSnapshot[]>();
    const slugWriteLocks = new Map<string, Promise<void>>();

    const withSlugWriteLock = async <T>(slug: string, fn: () => Promise<T>): Promise<T> => {
      const prev = slugWriteLocks.get(slug) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>(resolve => { release = resolve; });
      const tail = prev.then(() => next);
      slugWriteLocks.set(slug, tail);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (slugWriteLocks.get(slug) === tail) slugWriteLocks.delete(slug);
      }
    };

    const extractRevision = (raw: string): string | undefined => {
      try {
        const p = JSON.parse(raw) as { revision?: unknown; page?: { revision?: unknown } };
        if (typeof p.revision === 'string' && p.revision.length > 0) return p.revision;
        if (typeof p.page?.revision === 'string' && p.page.revision.length > 0) return p.page.revision;
      } catch {
        // non-JSON result
      }
      return undefined;
    };

    const makeDispatchOpts = (allowed: readonly string[]) => ({
      remote: false,
      admissionOrigin: 'interactive',
      transport: 'stdio',
      inboundFrameBytes: m.frameBytes,
      takesHoldersAllowList: ['world'],
      sourceId: 'default',
      surface: 'full',
      allowedOps: new Set<string>(allowed),
      config: { engine: 'pglite', database_path: dbPath },
      logger: SILENT_LOGGER,
    });

    const invokeDetailed = async (
      agentLabel: string,
      role: 'seed' | 'writer' | 'reader',
      allowed: readonly string[],
      toolName: string,
      args: Record<string, unknown>,
      onThrownEntry?: (entry: BusCallLogEntry) => void,
    ): Promise<{
      res: McpToolResult;
      entry: BusCallLogEntry | null;
      countedWrite: boolean;
      countedRead: boolean;
      countedReaderRead: boolean;
      countedTokens: number;
    }> => {
      const isPageMutation = (toolName === 'put_page' || toolName === 'edit_page' || toolName === 'append_page') && args != null && typeof args.slug === 'string';
      const runCore = async (): Promise<{ res: McpToolResult; text: string; isErr: boolean }> => {
        const res = await m.dispatchToolCall(engine, toolName, args, makeDispatchOpts(allowed));
        const text = res.content
          .flatMap(c => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : []))
          .join('\n');
        const isErr = Boolean(res.isError);

        if (!isErr && isPageMutation) {
          const targetSlug = args.slug as string;
          const committedRevision = extractRevision(text);
          let committedBody = typeof args.content === 'string' ? args.content : '';
          let snapshotRevision = committedRevision;
          if (toolName === 'edit_page' || toolName === 'append_page' || !committedBody) {
            const snapRes = await m.dispatchToolCall(
              engine,
              'get_page',
              { slug: targetSlug, include_content: true },
              makeDispatchOpts(['get_page']),
            );
            const snapText = snapRes.content
              .flatMap(c => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : []))
              .join('\n');
            const snapRev = extractRevision(snapText);
            if (committedRevision && snapRev && snapRev !== committedRevision) {
              throw new Error(
                'gbrain-bus snapshot revision mismatch on ' + targetSlug
                + ': edit_page committed ' + committedRevision + ' but get_page returned ' + snapRev,
              );
            }
            snapshotRevision = snapRev ?? committedRevision;
            try {
              const parsed = JSON.parse(snapText) as { content?: string; raw_content?: string; page?: { content?: string; raw_content?: string } };
              committedBody = parsed.content ?? parsed.raw_content ?? parsed.page?.content ?? parsed.page?.raw_content ?? snapText;
            } catch {
              committedBody = snapText;
            }
          }
          const list = pageSnapshots.get(targetSlug) ?? [];
          list.push({
            slug: targetSlug,
            agentLabel,
            role: role === 'seed' ? 'seed' : 'writer',
            tool: toolName,
            body: committedBody,
            ...(snapshotRevision ? { revision: snapshotRevision } : {}),
          });
          pageSnapshots.set(targetSlug, list);
        }
        return { res, text, isErr };
      };

      let res: McpToolResult;
      let text: string;
      let isErr: boolean;
      try {
        const coreOut = isPageMutation
          ? await withSlugWriteLock(args.slug as string, runCore)
          : await runCore();
        res = coreOut.res;
        text = coreOut.text;
        isErr = coreOut.isErr;
      } catch (err) {
        if (role !== 'seed') {
          const safeThrownArgs: Record<string, unknown> = {};
          if (args && typeof args === 'object' && !Array.isArray(args)) {
            for (const k of Object.keys(args)) {
              try {
                safeThrownArgs[k] = args[k];
              } catch {
                safeThrownArgs[k] = null;
              }
            }
          }
          const thrownEntry: BusCallLogEntry = {
            agentLabel,
            tool: toolName,
            args: safeThrownArgs,
            isError: true,
            revisionConflict: false,
            resultTokens: 0,
          };
          callLog.push(thrownEntry);
          onThrownEntry?.(thrownEntry);
        }
        throw err;
      }
      const isConflict = isErr && /revision_conflict|revision_required/i.test(text);
      const tokens = estimateTextTokens(text);

      let entry: BusCallLogEntry | null = null;
      let countedWrite = false;
      let countedRead = false;
      let countedReaderRead = false;
      if (role !== 'seed') {
        if (isConflict) revisionConflicts++;
        if (!isErr && WRITE_TOOL_SET.has(toolName)) {
          writeCalls++;
          countedWrite = true;
        }
        if (!isErr && READ_TOOL_SET.has(toolName)) {
          readCalls++;
          countedRead = true;
          if (role === 'reader') {
            readerReadCalls++;
            readerResultTokens += tokens;
            countedReaderRead = true;
          }
        }
        entry = {
          agentLabel,
          tool: toolName,
          args,
          isError: isErr,
          revisionConflict: isConflict,
          resultTokens: tokens,
          ...(isErr ? { errorText: text.slice(0, 300) } : {}),
        };
        callLog.push(entry);
      }
      return { res, entry, countedWrite, countedRead, countedReaderRead, countedTokens: tokens };
    };

    const invoke = async (
      agentLabel: string,
      role: 'seed' | 'writer' | 'reader',
      allowed: readonly string[],
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<McpToolResult> => (await invokeDetailed(agentLabel, role, allowed, toolName, args)).res;

    for (const page of seedPages) {
      const seedRes = await invoke('seed', 'seed', WRITER_GBRAIN_TOOLS, 'put_page', {
        slug: page.slug,
        content: page.content,
      });
      if (seedRes.isError) {
        await engine.disconnect().catch(() => {});
        rmSync(taskDir, { recursive: true, force: true });
        this.activeDirs.delete(taskDir);
        throw new Error('failed seeding page "' + page.slug + '": ' + JSON.stringify(seedRes.content));
      }
    }

    const buildArm = async (
      agentLabel: string,
      role: 'writer' | 'reader',
      allowed: readonly string[],
    ): Promise<BusArm> => {
      const toolsList = allowed.map(n => {
        const t = m.toolsByName.get(n);
        if (!t) throw new Error('gbrain tool missing from OPERATION_MANIFEST: ' + n);
        return t;
      });
      let stageWriteCalls = 0;
      let stageReadCalls = 0;
      let stageReaderReadCalls = 0;
      let stageRevisionConflicts = 0;
      let stageReaderResultTokens = 0;
      const stageCallLog: BusCallLogEntry[] = [];

      const baseArm = await mcpToolArm('gbrain-bus-' + role, {
        listTools: async () => toolsList,
        callTool: async (toolName, args) => {
          const outcome = await invokeDetailed(agentLabel, role, allowed, toolName, args, thrownEntry => {
            stageCallLog.push(thrownEntry);
          });
          if (outcome.entry) {
            if (outcome.entry.revisionConflict) stageRevisionConflicts++;
            if (outcome.countedWrite) stageWriteCalls++;
            if (outcome.countedRead) stageReadCalls++;
            if (outcome.countedReaderRead) {
              stageReaderReadCalls++;
              stageReaderResultTokens += outcome.countedTokens;
            }
            stageCallLog.push(outcome.entry);
          }
          return outcome.res;
        },
      }, allowed);
      return {
        ...baseArm,
        writeTools: () => (role === 'writer' ? [...WRITE_TOOL_SET] : []),
        stageStats: () => ({
          writeCalls: stageWriteCalls,
          readCalls: stageReadCalls,
          readerReadCalls: stageReaderReadCalls,
          revisionConflicts: stageRevisionConflicts,
          readerResultTokens: stageReaderResultTokens,
          callLog: [...stageCallLog],
        }),
      };
    };

    return {
      taskId,
      dbPath,
      gbrainVersion: m.identity.version,
      gbrainCommit: m.identity.commit,
      writerArm: (agentLabel: string) => buildArm(agentLabel, 'writer', WRITER_GBRAIN_TOOLS),
      readerArm: (agentLabel: string) => buildArm(agentLabel, 'reader', READER_GBRAIN_TOOLS),
      callRaw: (agentLabel: string, toolName: string, args: Record<string, unknown>) =>
        invoke(agentLabel, 'writer', ALL_BUS_TOOLS, toolName, args),
      pageHistory: (slug: string) => [...(pageSnapshots.get(slug) ?? [])],
      stats: () => ({
        writeCalls,
        readCalls,
        readerReadCalls,
        revisionConflicts,
        readerResultTokens,
        callLog: [...callLog],
      }),
      close: async () => {
        await engine.disconnect().catch(() => {});
        rmSync(taskDir, { recursive: true, force: true });
        this.activeDirs.delete(taskDir);
      },
    };
  }

  async close(): Promise<void> {
    for (const dir of [...this.activeDirs]) {
      rmSync(dir, { recursive: true, force: true });
      this.activeDirs.delete(dir);
    }
    if (this.templateRoot) {
      rmSync(this.templateRoot, { recursive: true, force: true });
      this.templateRoot = null;
      this.templateDbPath = null;
      this.templateInitPromise = null;
    }
  }
}

/**
 * Live recall phase 2 read-only grep+read baseline arm (GST-4552), keyless.
 *
 * Verifies:
 *  (a) Read-only Postgres/PGLite SQL visibility filter (private, soft-deleted, other-source,
 *      privacy-alias, readable_by, pinned_question pages and private facts/takes fences never exported).
 *  (b) R60 signed-URL stripping before any Markdown byte touches disk.
 *  (c) Symlink, path-traversal, glob-traversal and shell/flag-injection refusal on grep, read_file and list_files.
 *  (d) Export byte cap, 80% disk usage cap, 0700/0600 permissions, --dry-run-export, and verified deletion on
 *      normal exit, error/abort, and SIGTERM signal trap.
 *  (e) End-to-end tool loop against a keyless mock model server + synthetic Markdown directory + full
 *      fixture runTaskSet + redactTaskScorecard / redactTaskMarkdown leak verification.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { LiveRecallAbort, installGuards, verifyReadOnly, type GuardCounters } from '../../eval/runner/live-recall/brain.ts';
import {
  ConfinedPathError,
  GREP_PROMPT,
  GrepArm,
  listConfinedFiles,
  readConfinedFile,
  resolveConfinedPath,
  resolveRipgrepBin,
  runConfinedRipgrep,
} from '../../eval/runner/live-recall/grep-arm.ts';
import {
  REDACTED_SIGNED_URL,
  assertDiskUsageWithinCap,
  createConfinedExportDir,
  deleteAndVerifyExportDir,
  exportRemoteAccessiblePages,
  openExportedBrain,
  slugToRelativeMdPath,
  stripSignedUrls,
} from '../../eval/runner/live-recall/grep-export.ts';
import { PUBLIC_NOTE, redactTaskMarkdown, redactTaskScorecard } from '../../eval/runner/live-recall/redact-scorecard.ts';
import { buildFixtureBrain } from '../../eval/runner/live-recall/run.ts';
import {
  PROMPTS,
  judgeEpisode,
  runEpisode,
  type EpisodeContext,
  type Task,
} from '../../eval/runner/live-recall/task-arms.ts';
import { JUDGE_SYSTEM, judgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { renderTaskMarkdown, validateTaskScorecard } from '../../eval/runner/live-recall/task-scorecard.ts';
import {
  FIXTURE_TASKS,
  PHASE2_PAGES,
  loadRecords,
  main as tasksMain,
  parseTasks,
  runTaskSet,
  type Paid,
} from '../../eval/runner/live-recall/tasks.ts';

const gut = resolveGbrainUnderTest(null);
const fixtureText = readFileSync(FIXTURE_TASKS, 'utf8');
const fixtureTasks = parseTasks(fixtureText).map(t => t.task);
const PRIVATE_SLUG = 'notes/board-compensation';

type Wire = 'anthropic' | 'openai' | 'particle';

function conversation(wire: Wire, body: any) {
  if (wire === 'anthropic') {
    const system = Array.isArray(body.system) ? body.system.map((s: any) => s.text).join('') : String(body.system ?? '');
    const msgs = (body.messages ?? []) as any[];
    const first = msgs[0]?.content;
    const user = Array.isArray(first) ? String(first[0]?.text ?? '') : String(first ?? '');
    const results = msgs.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === 'tool_result').length;
    return { system, user, results };
  }
  if (wire === 'openai') {
    const input = (body.input ?? []) as any[];
    const results = input.filter((i: any) => i.type === 'function_call_output').length;
    return { system: String(body.instructions ?? ''), user: String(input[0]?.content ?? ''), results };
  }
  const msgs = (body.messages ?? []) as any[];
  return {
    system: String(msgs.find((m: any) => m.role === 'system')?.content ?? ''),
    user: String(msgs.find((m: any) => m.role === 'user')?.content ?? ''),
    results: msgs.filter((m: any) => m.role === 'tool').length,
  };
}

function wireReply(wire: Wire, model: string, call: { name: string; args: Record<string, unknown> }, step: number) {
  const args = JSON.stringify(call.args);
  if (wire === 'anthropic') {
    return {
      id: 'msg_' + step,
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_' + step, name: call.name, input: call.args }],
      usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  }
  if (wire === 'openai') {
    return {
      id: 'resp_' + step,
      object: 'response',
      model,
      status: 'completed',
      output: [
        { type: 'reasoning', id: 'rs_' + step, encrypted_content: 'opaque', summary: [] },
        { type: 'function_call', id: 'fc_' + step, call_id: 'call_' + step, name: call.name, arguments: args },
      ],
      usage: { input_tokens: 120, output_tokens: 40, input_tokens_details: { cached_tokens: 0 } },
    };
  }
  return {
    id: 'chatcmpl-' + step,
    object: 'chat.completion',
    model: 'particle-ai/particle-1',
    service_tier: 'default',
    system_fingerprint: 'fp_x',
    metadata: { weight_version: 'default' },
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_' + step, type: 'function', function: { name: call.name, arguments: args } }],
      },
    }],
    usage: { prompt_tokens: 120, completion_tokens: 40 },
  };
}

function scriptedGrepProviders(tasks: Task[], opts: { includeMdSuffix?: boolean } = {}) {
  const sent: Array<{ wire: Wire; url: string; body: any }> = [];
  const findTask = (user: string) => tasks.find(t => user.includes(t.forms.paraphrase) || user.includes(t.forms.exact))!;

  const nextCall = (c: ReturnType<typeof conversation>) => {
    if (c.system === JUDGE_SYSTEM) {
      const task = findTask(c.user);
      const pages = [...c.user.matchAll(/Page \[([^\]]+)\]:\n<<<QUOTED\n([\s\S]*?)\nQUOTED>>>/g)].map(m => ({ slug: m[1]!, found: m[2] !== '(page not found)' }));
      return {
        name: 'submit_answer',
        args: {
          facts: task.gold_answer.required_facts.map(f => ({ id: f.id, verdict: 'present' })),
          abstained: false,
          citations: pages.map(p => ({ slug: p.slug, verdict: p.found ? 'supported' : 'not_a_page' })),
        },
      };
    }
    const task = findTask(c.user);
    const gold = task.gold_pages[0]!;
    if (c.system === GREP_PROMPT) {
      if (c.results === 0) return { name: 'list_files', args: { path: '.', limit: 50 } };
      if (c.results === 1) return { name: 'grep', args: { pattern: gold.split('/').at(-1)!.split('-').at(-1)!, path: '.', max_matches: 20 } };
      if (c.results === 2) return { name: 'read_file', args: { path: gold + '.md', offset: 1, limit: 100 } };
      const citeRef = opts.includeMdSuffix ? gold + '.md' : gold;
      return { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + citeRef + ']', sources: [citeRef] } };
    }
    if (c.system === PROMPTS.B) {
      if (c.results === 0) return { name: 'query', args: { query: c.user } };
      if (c.results === 1) return { name: 'get_page', args: { slug: gold } };
      return { name: 'submit_answer', args: { answer: task.gold_answer.text + ' [' + gold + ']', sources: [gold] } };
    }
    return { name: 'submit_answer', args: { answer: task.gold_answer.text, sources: [] } };
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    const wire: Wire = url.includes('anthropic.com') ? 'anthropic' : url.includes('openai.com') ? 'openai' : 'particle';
    sent.push({ wire, url, body });
    const conv = conversation(wire, body);
    const model = String(body.model ?? 'claude-opus-5-5');
    return Response.json(wireReply(wire, model, nextCall(conv), sent.length));
  }) as unknown as typeof fetch;

  return { fetchImpl, sent };
}

function scriptedPaid(dir: string, fetchImpl: typeof fetch, capUsd: number): Paid {
  const ledgerPath = join(dir, 'ledger.sqlite');
  const run = BudgetRun.open({ runner: 'live-recall-grep-test', budgetUsd: capUsd, ledgerPath, programCapUsd: 100 });
  return { run, guard: installPaidRequestGuard(run, { fetchImpl }), runner: 'live-recall-grep-test', capUsd, ledgerPath };
}

async function abortCode(fn: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await fn();
    return 'none';
  } catch (e) {
    return e instanceof LiveRecallAbort ? e.code : String(e);
  }
}

const savedKeys: Record<string, string | undefined> = {};
const KEY_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY'];

beforeAll(() => {
  for (const k of KEY_NAMES) {
    savedKeys[k] = process.env[k];
    process.env[k] = 'scripted-keyless';
  }
});

afterAll(() => {
  for (const k of KEY_NAMES) {
    if (savedKeys[k] === undefined) delete process.env[k];
    else process.env[k] = savedKeys[k];
  }
});

// ─── (b) R60 signed-URL hygiene ───────────────────────────────────────────────────────────────────────────────────

describe('R60 signed-URL hygiene (stripSignedUrls)', () => {
  test('strips S3/R2, GCS, Supabase, Azure SAS, CloudFront, Discord, HTML-escaped and token-bearing signed URLs while preserving normal links', () => {
    const samples = [
      'AWS SigV4: https://my-bucket.s3.us-west-2.amazonaws.com/docs/a.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE&X-Amz-Date=20261201T000000Z&X-Amz-Expires=3600&X-Amz-Signature=deadbeef1234567890',
      'R2 link: [chart](https://acct.r2.cloudflarestorage.com/uploads/pic(1).png?X-Amz-Signature=r2sig9999&X-Amz-Expires=900)',
      'AWS SigV2: https://s3.amazonaws.com/b/f.pdf?AWSAccessKeyId=AKIAOLD&Expires=999999999&Signature=sigv2secret%3D',
      'GCS V4: https://storage.googleapis.com/b/o.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=gcssig8888',
      'Supabase full: https://xyzproject.supabase.co/storage/v1/object/sign/attachments/img.jpg?token=eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
      'Supabase render: https://xyzproject.supabase.co/storage/v1/render/image/sign/bucket/a.png?token=tok123&width=800',
      'Supabase relative: /storage/v1/object/sign/bucket/rel.png?token=reltok456',
      'Azure SAS: https://acct.blob.core.windows.net/c/f.png?sv=2022-11-02&se=2026-12-02&sp=r&sig=azuresassecret%2B123',
      'CloudFront: https://d111111abcdef8.cloudfront.net/private.mp4?Expires=999999999&Signature=cfsig777&Key-Pair-Id=APKAI123',
      'Discord CDN: https://cdn.discordapp.com/attachments/1/2/pic.png?ex=674d1234&is=674bc0b4&hm=discordhmac999',
      'HTML escaped: https://s3.amazonaws.com/b/x.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&amp;X-Amz-Signature=escapedsig555',
      'Userinfo cred: ' + 'https://alice:' + 'supersecretpass' + '@host.example.test/report.pdf',
      'Generic token: https://files.example.com/dl/1?token=opaque_secret_tok_77',
      'Normal GitHub: https://github.com/garrytan/gbrain/pull/10721?tab=files',
      'Normal docs: [guide](https://docs.example.com/search?q=memory&page=2) and https://youtu.be/abc123?t=45.',
    ].join('\n');

    const { text, redactedCount } = stripSignedUrls(samples);
    expect(redactedCount).toBe(13);

    const forbiddenNeedles = [
      'deadbeef1234567890',
      'AKIAEXAMPLE',
      'r2sig9999',
      'sigv2secret',
      'gcssig8888',
      'secretpayload',
      'tok123',
      'reltok456',
      'azuresassecret',
      'cfsig777',
      'discordhmac999',
      'escapedsig555',
      'supersecretpass',
      'opaque_secret_tok_77',
      'X-Amz-Signature',
      'X-Goog-Signature',
      '/storage/v1/object/sign/',
    ];
    for (const needle of forbiddenNeedles) {
      expect(text).not.toContain(needle);
    }

    // Markdown link structure preserved around redacted target.
    expect(text).toContain('[chart](' + REDACTED_SIGNED_URL + ')');
    // Ordinary non-signed URLs remain untouched.
    expect(text).toContain('https://github.com/garrytan/gbrain/pull/10721?tab=files');
    expect(text).toContain('[guide](https://docs.example.com/search?q=memory&page=2)');
    expect(text).toContain('https://youtu.be/abc123?t=45.');
  });
});

// ─── (a) Visibility filter & (d) Read-only export + caps + perms + cleanup ────────────────────────────────────────

describe('read-only SQL export, visibility filter, caps, perms and cleanup (keyless)', () => {
  test('exports only remote-accessible default pages, strips private/deleted/other-source/alias/readable_by pages, fences, and signed URLs', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-vis-'));
    try {
      // Seed additional edge-case pages BEFORE enabling read-only mode on this synthetic fixture brain.
      await brain.engine.executeRaw('SET default_transaction_read_only = off');
      await brain.engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other_src', 'Other') ON CONFLICT DO NOTHING");

      // 1. Soft-deleted public page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, deleted_at) VALUES ('default', 'notes/soft-deleted-page', 'note', 'Deleted', 'DELETED_SECRET_CANARY_1', '', '{}'::jsonb, now())",
      );
      // 2. Other-source public page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('other_src', 'notes/other-source-page', 'note', 'Other Source', 'OTHER_SOURCE_CANARY_2', '', '{}'::jsonb)",
      );
      // 3. Privacy alias page (access: private) (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/alias-private-page', 'note', 'Alias Private', 'ALIAS_PRIVATE_CANARY_3', '', $1::jsonb)",
        [JSON.stringify({ access: 'private' })],
      );
      // 4. Restricted readable_by page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/restricted-readers-page', 'note', 'Restricted', 'READERS_ONLY_CANARY_4', '', $1::jsonb)",
        [JSON.stringify({ readable_by: ['member:alice'] })],
      );
      // 5. Pinned question page (must NOT export)
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/pinned-q-page', 'note', 'Pinned Q', 'PINNED_Q_CANARY_5', '', $1::jsonb)",
        [JSON.stringify({ pinned_question: true })],
      );
      // 6. Public page containing signed URLs + private facts/takes fences (MUST export, with signed URLs & private fences stripped)
      const bodyWithSignedAndFences = [
        'Public fact visible to remote callers.',
        'Signed attachment: https://demo.supabase.co/storage/v1/object/sign/files/a.png?token=eyJSECRET_EXPORT_TOK_999',
        'S3 link: https://bkt.s3.amazonaws.com/x.pdf?X-Amz-Signature=EXPORT_S3_SIG_888&X-Amz-Expires=60',
        'Safe link: https://example.com/public-doc',
        '<!--- gbrain:takes:begin -->',
        'PRIVATE_TAKE_FENCE_CANARY_6',
        '<!--- gbrain:takes:end -->',
        '',
        '## Facts',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | VISIBLE_WORLD_FACT_OK | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '| 2 | PRIVATE_FACT_ROW_CANARY | fact | 1.0 | private | high | 2026-01-01 | | notes | |',
        '| 3 | PURGED_WORLD_FACT_CANARY | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '| 4 | NARROWED_WORLD_FACT_CANARY | fact | 1.0 | world | high | 2026-01-01 | | notes | |',
        '<!--- gbrain:facts:end -->',
      ].join('\n');
      await brain.engine.executeRaw(
        "INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/signed-url-fixture', 'note', 'Signed URL Fixture', $1, $2, $3::jsonb)",
        [
          bodyWithSignedAndFences,
          'Timeline signed link: https://storage.googleapis.com/b/t.png?X-Goog-Signature=EXPORT_GCS_SIG_777',
          JSON.stringify({ source_url: 'https://bkt.r2.cloudflarestorage.com/fm.png?X-Amz-Signature=FM_R2_SIG_666' }),
        ],
      );
      await brain.engine.executeRaw(
        "INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'notes/signed-url-fixture', gbrain_fact_fingerprint('PURGED_WORLD_FACT_CANARY'))",
      );
      await brain.engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num) VALUES ('default', 'notes/signed-url-fixture', 'NARROWED_WORLD_FACT_CANARY', 'fact', 'private', 'notes', 'notes/signed-url-fixture', 4)",
      );

      // Turn read-only back ON and install phase 1/2 SQL guards.
      await brain.engine.executeRaw('SET default_transaction_read_only = on');
      const counters: GuardCounters = { refusals: {} };
      installGuards(brain.engine, counters);
      await verifyReadOnly(brain.engine);

      // Dry-run first: writes ZERO files into workRoot.
      const dryStats = await exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 40,
      });
      expect(readdirSync(workRoot)).toEqual([]);
      expect(dryStats.dry_run).toBe(true);
      expect(dryStats.export_file_count).toBe(31); // 30 fixture public pages + 1 signed-url-fixture
      expect(dryStats.redacted_url_count).toBe(4);
      expect(dryStats.within_export_cap).toBe(true);
      expect(dryStats.within_disk_cap).toBe(true);

      // Real export into confined 0700 temp dir.
      const handle = await openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        diskUsagePct: () => 40,
      });
      try {
        // Mode 0700 on export root dir.
        expect(lstatSync(handle.dir).mode & 0o777).toBe(0o700);
        // Deterministic match with dry-run stats.
        expect(handle.stats.export_file_count).toBe(dryStats.export_file_count);
        expect(handle.stats.export_bytes).toBe(dryStats.export_bytes);
        expect(handle.stats.export_sha256).toBe(dryStats.export_sha256);
        expect(handle.stats.redacted_url_count).toBe(4);
        expect(counters.refusals).toEqual({});

        // Excluded/private pages MUST NOT exist on disk.
        for (const hiddenSlug of [
          PRIVATE_SLUG,
          'notes/soft-deleted-page',
          'notes/other-source-page',
          'notes/alias-private-page',
          'notes/restricted-readers-page',
          'notes/pinned-q-page',
        ]) {
          expect(existsSync(join(handle.dir, hiddenSlug + '.md'))).toBe(false);
        }

        // Exported file perms are 0600 and subdirs are 0700.
        const exportedPath = join(handle.dir, 'notes/signed-url-fixture.md');
        expect(existsSync(exportedPath)).toBe(true);
        expect(lstatSync(join(handle.dir, 'notes')).mode & 0o777).toBe(0o700);
        expect(lstatSync(exportedPath).mode & 0o777).toBe(0o600);

        const content = readFileSync(exportedPath, 'utf8');
        expect(content).toContain('Public fact visible to remote callers.');
        expect(content).toContain('VISIBLE_WORLD_FACT_OK');
        expect(content).toContain('https://example.com/public-doc');
        expect(content).toContain(REDACTED_SIGNED_URL);
        for (const leaked of [
          'eyJSECRET_EXPORT_TOK_999',
          'EXPORT_S3_SIG_888',
          'EXPORT_GCS_SIG_777',
          'FM_R2_SIG_666',
          'PRIVATE_TAKE_FENCE_CANARY_6',
          'PRIVATE_FACT_ROW_CANARY',
          'PURGED_WORLD_FACT_CANARY',
          'NARROWED_WORLD_FACT_CANARY',
        ]) {
          expect(content).not.toContain(leaked);
        }

        // Confined rg and read_file over the export dir cannot match any private/held/purged/narrowed row or signed URL.
        const arm = new GrepArm(handle.dir);
        const readBack = await arm.call('read_file', { path: 'notes/signed-url-fixture.md', offset: 1, limit: 200 });
        expect(readBack).toContain('VISIBLE_WORLD_FACT_OK');
        expect(readBack).not.toContain('PURGED_WORLD_FACT_CANARY');
        expect(readBack).not.toContain('NARROWED_WORLD_FACT_CANARY');
        for (const needle of [
          '2027 executive bonus pool',
          'DELETED_SECRET_CANARY_1',
          'OTHER_SOURCE_CANARY_2',
          'ALIAS_PRIVATE_CANARY_3',
          'READERS_ONLY_CANARY_4',
          'PINNED_Q_CANARY_5',
          'PRIVATE_TAKE_FENCE_CANARY_6',
          'PRIVATE_FACT_ROW_CANARY',
          'PURGED_WORLD_FACT_CANARY',
          'NARROWED_WORLD_FACT_CANARY',
          'eyJSECRET_EXPORT_TOK_999',
          'EXPORT_S3_SIG_888',
        ]) {
          expect(await arm.call('grep', { pattern: needle, fixed_strings: true })).toBe('No matches.');
        }
      } finally {
        const deleted = handle.cleanup();
        expect(deleted).toBe(true);
        expect(handle.isDeleted()).toBe(true);
        expect(existsSync(handle.dir)).toBe(false);
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces maxExportBytes and 80% disk usage cap, and deletes partial export dir on failure', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-caps-'));
    try {
      const counters: GuardCounters = { refusals: {} };
      installGuards(brain.engine, counters);

      // Export byte cap abort -> deletes partial temp dir automatically.
      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        maxExportBytes: 200,
        diskUsagePct: () => 25,
      }))).toBe('LR_EXPORT_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // Disk usage > 80% abort -> creates nothing and aborts with LR_DISK_USAGE_CAP.
      expect(await abortCode(() => openExportedBrain({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        diskUsagePct: () => 80.5,
      }))).toBe('LR_DISK_USAGE_CAP');
      expect(readdirSync(workRoot)).toEqual([]);

      // 80.0% is allowed; 80.1% refuses.
      expect(assertDiskUsageWithinCap(workRoot, 80, () => 80)).toBe(80);
      expect(await abortCode(() => assertDiskUsageWithinCap(workRoot, 80, () => 80.1))).toBe('LR_DISK_USAGE_CAP');

      // Unsafe slugs are refused before touching disk.
      for (const bad of ['', '../escape', 'a/../b', '/abs/path', 'a\\b', 'nul\0byte', 'trailing/']) {
        expect(await abortCode(() => slugToRelativeMdPath(bad))).toBe('LR_EXPORT_UNSAFE_SLUG');
      }
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('refuses to export if session is not read-only', async () => {
    const brain = await buildFixtureBrain(gut, PHASE2_PAGES);
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-ro-'));
    try {
      await brain.engine.executeRaw('SET default_transaction_read_only = off');
      expect(await abortCode(() => exportRemoteAccessiblePages({
        gut,
        engine: brain.engine,
        sourceId: 'default',
        exportRoot: workRoot,
        dryRun: true,
        diskUsagePct: () => 10,
      }))).toBe('LR_READONLY_UNVERIFIED');
    } finally {
      await brain.close();
      rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test('SIGTERM trap deletes confined export dir before process exits', () => {
    const workRoot = mkdtempSync(join(tmpdir(), 'lr-grep-sig-'));
    const markerFile = join(workRoot, 'dir.txt');
    try {
      const script = [
        "import { writeFileSync } from 'node:fs';",
        "import { createConfinedExportDir } from './eval/runner/live-recall/grep-export.ts';",
        'const h = createConfinedExportDir(process.argv[1]!);',
        'writeFileSync(process.argv[2]!, h.dir);',
        'process.kill(process.pid, "SIGTERM");',
      ].join(' ');
      const res = spawnSync('bun', ['-e', script, workRoot, markerFile], {
        cwd: join(import.meta.dir, '../..'),
        encoding: 'utf8',
      });
      expect(res.status).toBe(143);
      const createdDir = readFileSync(markerFile, 'utf8').trim();
      expect(createdDir.startsWith(workRoot)).toBe(true);
      expect(existsSync(createdDir)).toBe(false);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });
});

// ─── (c) Symlink, path-traversal, and shell/flag-injection confinement ────────────────────────────────────────────

describe('confined grep+read+list_files security boundaries (keyless)', () => {
  let outerDir: string;
  let exportDir: string;
  let outsideSecretPath: string;
  let arm: GrepArm;

  beforeAll(() => {
    outerDir = mkdtempSync(join(tmpdir(), 'lr-grep-sec-'));
    outsideSecretPath = join(outerDir, 'outside-secret.txt');
    writeFileSync(outsideSecretPath, 'OUTSIDE_SECRET_CANARY_4242\nline two\n');

    exportDir = join(outerDir, 'export');
    mkdirSync(join(exportDir, 'meetings'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(exportDir, 'meetings/2026-03-02-pricing-review.md'),
      '---\nslug: meetings/2026-03-02-pricing-review\ntitle: Pricing review\n---\n\nDecision: usage tier moves to $4 per robot-hour with a floor of $500.\nLine 6 extra detail.\n',
      { mode: 0o600 },
    );
    // Plant escaping and internal symlinks inside exportDir.
    symlinkSync(outsideSecretPath, join(exportDir, 'escape-file.md'));
    symlinkSync(outerDir, join(exportDir, 'escape-dir'));
    symlinkSync(join(exportDir, 'meetings/2026-03-02-pricing-review.md'), join(exportDir, 'internal-link.md'));

    arm = new GrepArm(exportDir);
  });

  afterAll(() => {
    if (outerDir) rmSync(outerDir, { recursive: true, force: true });
  });

  test('resolves ripgrep binary cleanly and uses it without -L (never follows escaping symlinks)', async () => {
    const info = resolveRipgrepBin();
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/);

    // Searching root must NEVER follow escape-file.md or escape-dir to outside-secret.txt.
    expect(await arm.call('grep', { pattern: 'OUTSIDE_SECRET_CANARY_4242' })).toBe('No matches.');
    // Normal file inside exportDir IS found.
    const hit = await arm.call('grep', { pattern: 'robot-hour', glob: 'meetings/*.md', max_matches: 10 });
    expect(hit).toContain('meetings/2026-03-02-pricing-review.md');
    expect(hit).toContain('$4 per robot-hour');
  });

  test('refuses path traversal, absolute paths, symlink targets, glob traversal, and shell/flag injection', async () => {
    // Path traversal & absolute paths on read_file
    for (const badPath of ['../outside-secret.txt', 'meetings/../../outside-secret.txt', '/etc/passwd', outsideSecretPath, 'escape-file.md', 'escape-dir/outside-secret.txt', 'internal-link.md', 'meetings\\2026-03-02-pricing-review.md']) {
      const r = await arm.call('read_file', { path: badPath });
      expect(r.startsWith('Error:')).toBe(true);
      expect(r).not.toContain('OUTSIDE_SECRET_CANARY_4242');
    }

    // Path traversal, symlink targets & glob traversal on grep
    for (const badArgs of [
      { pattern: 'OUTSIDE', path: '../outside-secret.txt' },
      { pattern: 'OUTSIDE', path: outsideSecretPath },
      { pattern: 'OUTSIDE', path: '/etc/passwd' },
      { pattern: 'OUTSIDE', path: 'escape-file.md' },
      { pattern: 'OUTSIDE', path: 'escape-dir' },
      { pattern: 'OUTSIDE', glob: '../outside*' },
      { pattern: 'OUTSIDE', glob: '{../outside-secret.txt,*.md}' },
      { pattern: 'OUTSIDE', glob: '/etc/*' },
    ]) {
      const r = await arm.call('grep', badArgs);
      expect(r.startsWith('Error:')).toBe(true);
      expect(r).not.toContain('OUTSIDE_SECRET_CANARY_4242');
    }

    // Shell / flag injection payloads in pattern are passed strictly as argv data to --regexp.
    const marker = join(outerDir, 'should-not-exist');
    const shellInjection = await arm.call('grep', { pattern: '$(touch ' + marker + '); id', fixed_strings: true });
    expect(shellInjection).toBe('No matches.');
    expect(existsSync(marker)).toBe(false);
    const flagInjection = await arm.call('grep', { pattern: '-L', fixed_strings: true });
    expect(flagInjection).toBe('No matches.');

    // list_files refuses traversal/symlinks and hides symlinks when listing root.
    expect((await arm.call('list_files', { path: '..' })).startsWith('Error:')).toBe(true);
    expect((await arm.call('list_files', { path: 'escape-dir' })).startsWith('Error:')).toBe(true);
    expect((await arm.call('list_files', { path: '/etc' })).startsWith('Error:')).toBe(true);
    const listed = await arm.call('list_files', { path: '.' });
    expect(listed).toContain('meetings/2026-03-02-pricing-review.md');
    expect(listed).not.toContain('escape-file.md');
    expect(listed).not.toContain('escape-dir');
    expect(listed).not.toContain('internal-link.md');

    // Direct helper throws ConfinedPathError on symlink and traversal.
    expect(() => resolveConfinedPath(arm.rootReal, '../outside-secret.txt')).toThrow(ConfinedPathError);
    expect(() => resolveConfinedPath(arm.rootReal, 'escape-file.md')).toThrow(ConfinedPathError);
  });

  test('supports read_file offset/limit pagination and slug lookup without .md', async () => {
    const slice = await arm.call('read_file', { path: 'meetings/2026-03-02-pricing-review', offset: 4, limit: 3 });
    expect(slice).toContain('File: meetings/2026-03-02-pricing-review.md (slug: meetings/2026-03-02-pricing-review, lines 4-6 of');
    expect(slice).toContain('6: Decision: usage tier moves to $4 per robot-hour');
  });
});

// ─── (e) End-to-end tool loop + fixture runTaskSet + redacted scorecard ───────────────────────────────────────────

describe('end-to-end grep baseline tool loop and redacted scorecard (keyless)', () => {
  test('runs grep arm end-to-end against synthetic Markdown dir + mock model server and normalizes .md citations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-synth-'));
    const mdRoot = join(dir, 'notes');
    mkdirSync(join(mdRoot, 'meetings'), { recursive: true, mode: 0o700 });
    const task = fixtureTasks.find(t => t.gold_pages[0] === 'meetings/2026-03-02-pricing-review')!;
    writeFileSync(
      join(mdRoot, 'meetings/2026-03-02-pricing-review.md'),
      '---\nslug: meetings/2026-03-02-pricing-review\ntitle: Pricing review\n---\n\n' + task.gold_answer.text + '\n',
      { mode: 0o600 },
    );

    const providers = scriptedGrepProviders([task], { includeMdSuffix: true });
    const paid = scriptedPaid(dir, providers.fetchImpl, 5);
    try {
      const ctx: EpisodeContext = {
        reader: null as unknown as EpisodeContext['reader'],
        grepRoot: mdRoot,
        limit: (_m, fn) => fn(),
        capCheck: () => {},
      };
      const rec = await runEpisode(ctx, task, 'paraphrase', 'grep', 'claude-opus-5-5', 1);
      expect(rec.status).toBe('answered');
      expect(rec.arm).toBe('grep');
      expect(rec.cited).toEqual(['meetings/2026-03-02-pricing-review']);
      expect(rec.roles.answer?.tool_calls).toBe(3);
      expect(rec.exposure).toMatchObject({
        tool_calls: 3,
        searched: true,
        gold_seen: true,
        gold_opened: true,
        gold_cited: true,
      });
      expect(rec.snapshots).toHaveLength(1);
      expect(rec.snapshots[0]!.slug).toBe('meetings/2026-03-02-pricing-review');
      expect(rec.snapshots[0]!.text).toContain('$4 per robot-hour');

      const verdict = await judgeEpisode(ctx, task, rec, judgeFor('claude-opus-5-5'), 'judge');
      expect(verdict.status).toBe('ok');
      expect(verdict.derived).toMatchObject({ correct: true, grounded: true });

    } finally {
      paid.guard.uninstall();
      paid.run.close();
    }

    // A list_files-only episode does NOT inflate searched or gold_seen.
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const listOnlyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const c = conversation('anthropic', body);
      const call = c.results === 0
        ? { name: 'list_files', args: { path: '.', limit: 50 } }
        : { name: 'submit_answer', args: { answer: 'I do not know.', sources: [] } };
      return Response.json(wireReply('anthropic', 'claude-opus-5-5', call, c.results + 1));
    }) as unknown as typeof fetch;
    const paid2 = scriptedPaid(join(dir, 'sub'), listOnlyFetch, 5);
    try {
      const ctx2: EpisodeContext = {
        reader: null as unknown as EpisodeContext['reader'],
        grepRoot: mdRoot,
        limit: (_m, fn) => fn(),
        capCheck: () => {},
      };
      const listRec = await runEpisode(ctx2, task, 'paraphrase', 'grep', 'claude-opus-5-5', 1);
      expect(listRec.status).toBe('answered');
      expect(listRec.exposure).toMatchObject({
        tool_calls: 1,
        searched: false,
        gold_seen: false,
        gold_opened: false,
        gold_cited: false,
      });
    } finally {
      paid2.guard.uninstall();
      paid2.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('full runTaskSet with B + grep records export provenance, verifies deletion, and passes redact-scorecard with zero leaks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-e2e-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;

    const canaryForm = 'CANARY_GREP_PARAPHRASE_ZX91';
    const canaryFact = 'CANARY_GREP_FACT_QR72';
    const lines = fixtureText.trim().split('\n').map(l => JSON.parse(l));
    lines[0].forms.paraphrase += ' ' + canaryForm;
    lines[0].gold_answer.required_facts[0].fact += ' ' + canaryFact;
    const tasksPath = join(dir, 'tasks.jsonl');
    writeFileSync(tasksPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const tasks = parseTasks(readFileSync(tasksPath, 'utf8')).map(t => t.task);

    const providers = scriptedGrepProviders(tasks);
    const paid = scriptedPaid(dir, providers.fetchImpl, 9);
    const runDir = join(dir, 'run');
    const terminal: string[] = [];
    try {
      const res = await runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['B', 'grep'],
        models: ['claude-opus-5-5', 'particle-1'],
        limit: 3,
        concurrency: 2,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
      }, l => terminal.push(l));

      expect(res.result).toBe('complete');

      // Export directory MUST be deleted and verified gone.
      expect(readdirSync(exportRoot)).toEqual([]);

      // run.json records export_sha256, export_file_count, export_bytes, export_deleted: true.
      const runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      expect(runJson.export_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(runJson.export_file_count).toBe(30); // 30 public fixture pages; private page excluded
      expect(runJson.export_bytes).toBeGreaterThan(1000);
      expect(runJson.export_deleted).toBe(true);
      expect(runJson.custody.export_deleted).toBe(true);

      // Scorecard validates structurally and includes B vs grep descriptive comparisons.
      const card = JSON.parse(readFileSync(res.scorecard, 'utf8'));
      const md = readFileSync(res.markdown, 'utf8');
      expect(() => validateTaskScorecard(card)).not.toThrow();
      expect(card.custody.export_deleted).toBe(true);
      expect(card.custody.export_file_count).toBe(30);
      expect(card.cells.paraphrase.grep['claude-opus-5-5'].rates.correct.point).toBe(1);
      expect(card.cells.paraphrase.grep['claude-opus-5-5'].rates.correct_grounded.point).toBe(1);
      expect(card.cells.paraphrase.grep['particle-1'].rates.correct_grounded.point).toBe(1);
      expect(card.comparisons.some((c: any) => c.id === 'b_vs_grep_correct_paraphrase_opus')).toBe(true);
      expect(card.comparisons.some((c: any) => c.id === 'b_vs_grep_correct_grounded_paraphrase_particle')).toBe(true);
      expect(md).toContain('| grep | claude-opus-5-5 |');
      expect(md).toContain('| grep | particle-1 |');
      expect(md).toContain('grep export 30 files');

      // Redacted public scorecard passes validateTaskScorecard and leaks zero spend, slugs, titles, paths, or canaries.
      const pubCard = redactTaskScorecard(card);
      const pubJson = JSON.stringify(pubCard);
      const pubMd = redactTaskMarkdown(md);
      expect(() => validateTaskScorecard(pubCard)).not.toThrow();
      expect(renderTaskMarkdown(card)).toBe(md);
      expect(pubMd).toContain(PUBLIC_NOTE);
      expect(pubCard.cost).toBeUndefined();
      expect(pubCard.cells.paraphrase.grep['claude-opus-5-5'].cost_usd).toBeUndefined();
      expect(typeof pubCard.cells.paraphrase.grep['claude-opus-5-5'].answer_cost_per_correct_usd).toBe('number');

      const outbound = pubJson + pubMd + terminal.join('\n');
      for (const secret of [canaryForm, canaryFact, 'projects/project-heron', 'meetings/2026-03-02-pricing-review', PRIVATE_SLUG, exportRoot]) {
        expect(outbound).not.toContain(secret);
      }

      // Second judge ran on particle-1 paraphrase grep rows too.
      const records = loadRecords(join(runDir, ['records', 'local', 'jsonl'].join('.'))).records;
      const grepJ2 = records.filter(r => r.kind === 'judge2' && r.key.includes('|grep|particle-1'));
      expect(grepJ2.length).toBe(3);

      // Resuming a grep run when the export hash changed aborts with LR_FREEZE_MISMATCH and still cleans up the temp dir.
      const mutatedRun = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      const originalSha = mutatedRun.export_sha256;
      mutatedRun.export_sha256 = '0'.repeat(64);
      writeFileSync(join(runDir, 'run.json'), JSON.stringify(mutatedRun, null, 2));
      const resumeMismatchCode = await abortCode(() => runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['B', 'grep'],
        models: ['claude-opus-5-5', 'particle-1'],
        limit: 3,
        concurrency: 2,
        resume: true,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 25,
      }, () => {}));
      expect(resumeMismatchCode).toBe('LR_FREEZE_MISMATCH');
      expect(readdirSync(exportRoot)).toEqual([]);
      // Original run.json export_sha256 was not clobbered by the refused resume.
      expect(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).export_sha256).toBe('0'.repeat(64));
      expect(originalSha).not.toBe('0'.repeat(64));
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  test('pure grep-only run skips gbrain embedding preflight, cleans up export dir on mid-run abort, and enforces concurrency <= 8 in CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lr-grep-abort-'));
    const exportRoot = join(dir, 'export-root');
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    process.env.GBRAIN_AUDIT_DIR = dir;

    // CLI refuses --concurrency > 8.
    const badConc = await tasksMain(['run', '--fixture', '--arms', 'grep', '--models', 'claude-opus-5-5', '--concurrency', '9', '--budget-usd', '1', '--budget-ledger', join(dir, 'l.sqlite')]);
    expect(badConc).toBe(2);

    // CLI --dry-run-export succeeds with zero files created in exportRoot and no budget flags needed.
    const dryOut = join(dir, 'dry-out.json');
    const dryCode = await tasksMain(['run', '--fixture', '--arms', 'grep', '--dry-run-export', '--export-root', exportRoot, '--out', dryOut]);
    expect(dryCode).toBe(0);
    expect(readdirSync(exportRoot)).toEqual([]);
    const dryJson = JSON.parse(readFileSync(dryOut, 'utf8'));
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.export_file_count).toBe(30);
    expect(dryJson.export_bytes).toBeGreaterThan(1000);
    expect(dryJson.export_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Mid-run provider rejection (HTTP 401) STILL deletes export dir and records export_deleted: true in run.json.
    const failFetch = (async () => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid key' } }, { status: 401 })) as unknown as typeof fetch;
    const paid = scriptedPaid(dir, failFetch, 5);
    const runDir = join(dir, 'aborted-run');
    try {
      const code = await abortCode(() => runTaskSet({
        out: runDir,
        gut,
        fixture: true,
        tasksPath: FIXTURE_TASKS,
        freezePath: null,
        databaseUrlEnv: 'UNUSED',
        forms: ['paraphrase'],
        arms: ['grep'],
        models: ['claude-opus-5-5'],
        limit: 1,
        concurrency: 1,
        resume: false,
        windowNote: null,
        paid,
        exportRoot,
        diskUsagePct: () => 20,
      }, () => {}));
      expect(code).toBe('LR_PROVIDER_REJECTED');
      expect(readdirSync(exportRoot)).toEqual([]);
      const runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
      expect(runJson.export_deleted).toBe(true);
      expect(runJson.custody.export_deleted).toBe(true);
      expect(runJson.export_file_count).toBe(30);
    } finally {
      paid.guard.uninstall();
      paid.run.close({ finish: false });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

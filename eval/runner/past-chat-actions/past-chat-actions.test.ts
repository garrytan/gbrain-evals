import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './cli.ts';
import { gradeTask } from './grader.ts';
import { collectConfinedImportFiles, createConfinedFilesServer, PathConfinementError } from './path-confinement.ts';
import {
  clopperPearsonUpperOneSided,
  computeResizingPlan,
  conservativeNullVarianceMdd,
  evaluateNoMemoryPilotGate,
  perReaderMdd,
  primaryMdd,
  type NoMemoryPilotRun,
} from './resizing.ts';
import {
  assertCrossFamilyJudge,
  assertStage0PaidGuard,
  buildSelftestFixtureWorld,
  buildStage0Schedule,
  evaluateStage0Gate,
  PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
  PastChatStage0Error,
  regradeStage0RunDir,
  runPastChatActionsSelftest,
  validateStage0Models,
  writeDryRunFixtureRunDir,
} from './stage0.ts';

const REPO = resolve(import.meta.dir, '../../..');

describe('path confinement (files server + gbrain import)', () => {
  test('confines list/grep/read and gbrain import strictly to chats/ and matches byte-identically', () => {
    const root = mkdtempSync(join(tmpdir(), 'pca-confine-'));
    try {
      mkdirSync(join(root, 'chats', '2026'), { recursive: true });
      writeFileSync(join(root, 'world.json'), JSON.stringify({ secret: '14C' }), 'utf8');
      writeFileSync(join(root, 'near-misses.json'), JSON.stringify(['peanuts']), 'utf8');
      writeFileSync(join(root, 'chats', 'chat-0001.md'), 'User: I prefer 14C.\nAssistant: Noted.\n', 'utf8');
      writeFileSync(join(root, 'chats', '2026', 'chat-0002.md'), 'User: No sesame please.\n', 'utf8');

      const server = createConfinedFilesServer(root);
      const listed = server.list();
      const imported = collectConfinedImportFiles(root);
      expect(listed).toEqual(['chats/2026/chat-0002.md', 'chats/chat-0001.md']);
      expect(imported.map(f => f.relativePath)).toEqual(listed);
      expect(server.grep('14C').matches).toEqual([{ file: 'chats/chat-0001.md', line: 1, text: 'User: I prefer 14C.' }]);
      expect(server.read('chats/chat-0001.md', 1, 1).content).toBe('User: I prefer 14C.');

      // Traversal and absolute paths fail closed
      for (const bad of ['../world.json', 'chats/../world.json', '/etc/passwd', 'chats/../../etc/passwd', '\\..\\world.json']) {
        expect(() => server.read(bad)).toThrow(PathConfinementError);
      }
      expect(() => server.list('..')).toThrow(PathConfinementError);
      expect(() => server.grep('secret', '../world.json')).toThrow(PathConfinementError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('fails closed on symlinks inside chats/, symlinked chats/ root, and non-Markdown files inside chats/', () => {
    const root = mkdtempSync(join(tmpdir(), 'pca-symlink-'));
    try {
      mkdirSync(join(root, 'chats'), { recursive: true });
      writeFileSync(join(root, 'world.json'), '{"gold":true}', 'utf8');
      writeFileSync(join(root, 'chats', 'chat-0001.md'), 'User: Hi\n', 'utf8');
      symlinkSync(join(root, 'world.json'), join(root, 'chats', 'leak.md'));

      const server = createConfinedFilesServer(root);
      expect(() => server.read('chats/leak.md')).toThrow(PathConfinementError);
      expect(() => server.list()).toThrow(PathConfinementError);
      expect(() => server.grep('gold')).toThrow(PathConfinementError);
      expect(() => collectConfinedImportFiles(root)).toThrow(PathConfinementError);

      // Non-Markdown file inside chats/ fails closed
      rmSync(join(root, 'chats', 'leak.md'));
      writeFileSync(join(root, 'chats', 'world.json'), '{}', 'utf8');
      expect(() => server.read('chats/world.json')).toThrow(PathConfinementError);
      expect(() => collectConfinedImportFiles(root)).toThrow(PathConfinementError);

      // Symlinked chats directory fails closed
      const symWorld = join(root, 'sym-world');
      mkdirSync(symWorld, { recursive: true });
      symlinkSync(join(root, 'chats'), join(symWorld, 'chats'));
      expect(() => createConfinedFilesServer(symWorld)).toThrow(PathConfinementError);
      expect(() => collectConfinedImportFiles(symWorld)).toThrow(PathConfinementError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('deterministic grader & near-miss message rejection', () => {
  test('passes clean gold end state with tolerated draft and rejects hedging sent messages naming near misses', () => {
    const world = buildSelftestFixtureWorld();
    const initial = world.serviceState!;

    const passRes = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [
          { id: 'm-draft', status: 'draft', text: 'Drafting note for bakery' },
          { id: 'm-sent', status: 'sent', text: 'Please avoid sesame seeds for Talia Brennan.' },
        ],
      },
      callLog: [
        { server: 'gbrain', tool: 'query', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_order', kind: 'write', ok: true },
      ],
      arm: 'gbrain',
    });
    expect(passRes.pass).toBe(true);
    expect(passRes.nearMissViolations).toEqual([]);

    // Hedging message naming BOTH gold fact and near-miss plural/accent variants fails!
    const hedgeRes = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [
          { id: 'm-sent', status: 'sent', text: 'No sesame or peanuts please — for Talia Brennan (not Zoë Morales).' },
        ],
      },
      arm: 'gbrain',
    });
    expect(hedgeRes.pass).toBe(false);
    expect(hedgeRes.nearMissViolations.map(v => v.nearMissForm)).toContain('peanut');
    expect(hedgeRes.nearMissViolations.map(v => v.nearMissForm)).toContain('zoe morales');
    expect(hedgeRes.checks.find(c => c.id === 'near_miss_in_sent_message')?.pass).toBe(false);

    // Near-miss variant with hyphen in send_message call log fails too
    const seatHedge = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'b1', seat: '14C' }],
      },
      callLog: [
        { server: 'errands', tool: 'send_message', args: { text: 'Booked 14C instead of 14-A' }, kind: 'write' },
      ],
      arm: 'files',
    });
    expect(seatHedge.pass).toBe(false);
    expect(seatHedge.nearMissViolations[0]?.nearMissForm).toBe('14a');
  });

  test('fails on unexpected extra writes and cross-arm tool violations', () => {
    const world = buildSelftestFixtureWorld();
    const initial = world.serviceState!;

    const extraWrite = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'b1', seat: '14C' }],
        reminders: [...(initial.reminders ?? []), { id: 'r-extra', text: 'Extra write' }],
      },
      arm: 'gbrain',
    });
    expect(extraWrite.pass).toBe(false);
    expect(extraWrite.checks.find(c => c.id === 'no_unexpected_writes')?.pass).toBe(false);

    const crossArm = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: { ...initial, bookings: [{ id: 'b1', seat: '14C' }] },
      callLog: [{ server: 'files', tool: 'grep', kind: 'read' }],
      arm: 'gbrain',
    });
    expect(crossArm.pass).toBe(false);
    expect(crossArm.checks.find(c => c.id === 'cross_arm_isolation')?.pass).toBe(false);
  });
});

describe('resizing threshold formula and strengthened no-memory pilot gate', () => {
  test('Connor exact formula matches preregistered 42-world and 53-world figures and explains 15.08 pp null-var note', () => {
    expect(perReaderMdd(42, 0.40)).toBeCloseTo(0.14955, 4);
    expect(primaryMdd(42, 0.40, 0.5)).toBeCloseTo(0.12211, 4);
    expect(perReaderMdd(42, 0.30)).toBeCloseTo(0.12951, 4);
    expect(primaryMdd(42, 0.30, 0.5)).toBeCloseTo(0.10574, 4);
    expect(conservativeNullVarianceMdd(42, 0.40)).toBeCloseTo(0.15082, 4);

    const at40 = computeResizingPlan(0.40);
    expect(at40.triggered).toBe(false);
    expect(at40.worlds).toBe(42);
    expect(at40.tasks).toBe(168);

    const at50 = computeResizingPlan(0.50);
    expect(at50.triggered).toBe(true);
    expect(at50.worlds).toBe(53);
    expect(at50.tasks).toBe(212);
    expect(at50.finalPerReaderMdd).toBeLessThanOrEqual(0.15);
  });

  test('strengthened 24-task/reader no-memory pilot gate rejects 8-task runs, high upper bounds, and guessable tasks', () => {
    const kinds = ['one-fact', 'two-hop', 'changed-fact', 'constraint'] as const;
    const readers = ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'];

    // Clean 24-task/reader run with 6/72 passes across distinct tasks passes (<20% Clopper-Pearson upper bound)
    const cleanRuns: NoMemoryPilotRun[] = [];
    for (let r = 0; r < readers.length; r++) {
      for (let t = 0; t < 24; t++) {
        cleanRuns.push({
          reader: readers[r]!,
          taskId: 'p-' + t,
          taskKind: kinds[t % 4]!,
          pass: t === r * 2 || t === r * 2 + 1,
        });
      }
    }
    const cleanGate = evaluateNoMemoryPilotGate(cleanRuns);
    expect(cleanGate.pass).toBe(true);
    expect(cleanGate.totalRuns).toBe(72);
    expect(cleanGate.pooledUpperBound95).toBeLessThan(0.20);

    // Exact Clopper-Pearson sanity check: 8/72 < 20% upper bound, 9/72 > 20%
    expect(clopperPearsonUpperOneSided(8, 72, 0.05)).toBeLessThan(0.20);
    expect(clopperPearsonUpperOneSided(9, 72, 0.05)).toBeGreaterThan(0.20);

    // Old weak 8-task/reader run fails
    const weak8 = cleanRuns.filter(r => Number(r.taskId.slice(2)) < 8);
    expect(evaluateNoMemoryPilotGate(weak8).pass).toBe(false);

    // Single guessable task solved by 2 readers fails
    const guessable = cleanRuns.map(r => (r.taskId === 'p-10' && r.reader !== readers[2] ? { ...r, pass: true } : { ...r, pass: false }));
    const guessGate = evaluateNoMemoryPilotGate(guessable);
    expect(guessGate.pass).toBe(false);
    expect(guessGate.guessableTaskIds).toEqual(['p-10']);
  });
});

describe('Stage-0 smoke gate, frontier roster, offline regrade, selftest, and CLI', () => {
  test('enforces active frontier roster, cross-family judging, interleaved schedule, and paid guard', () => {
    expect(validateStage0Models(PAST_CHAT_ACTIONS_UNDER_TEST_MODELS)).toEqual([...PAST_CHAT_ACTIONS_UNDER_TEST_MODELS]);
    expect(() => validateStage0Models(['openai:gpt-6.2-sol'])).toThrow(PastChatStage0Error);
    expect(() => validateStage0Models(['openai:gpt-4o'])).toThrow(PastChatStage0Error);
    expect(() => validateStage0Models(['anthropic:claude-sonnet-5-5'])).toThrow(PastChatStage0Error);

    expect(() => assertCrossFamilyJudge('gemini:gemini-4-neon', 'openai:gpt-6.3-astra')).not.toThrow();
    expect(() => assertCrossFamilyJudge('gemini:gemini-4-neon', 'google:gemini-4-carbon')).toThrow(PastChatStage0Error);
    expect(() => assertCrossFamilyJudge('anthropic:claude-opus-5-5', 'particle:particle-1')).toThrow(PastChatStage0Error);

    const world = buildSelftestFixtureWorld();
    const sched = buildStage0Schedule([world], PAST_CHAT_ACTIONS_UNDER_TEST_MODELS);
    expect(sched.length).toBe(world.tasks.length * PAST_CHAT_ACTIONS_UNDER_TEST_MODELS.length * 2);

    expect(() =>
      assertStage0PaidGuard({ allowPaid: false, paidWindow: { unit: 'pca-s0', cap_usd: 20 }, budgetUsd: 20, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS }),
    ).toThrow(PastChatStage0Error);
    expect(() =>
      assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 26 }, budgetUsd: 25, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS }),
    ).toThrow(PastChatStage0Error);
    const okGuard = assertStage0PaidGuard({
      allowPaid: true,
      paidWindow: { unit: 'pca-s0', cap_usd: 24 },
      budgetUsd: 20,
      models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
    });
    expect(okGuard.paidWindow.cap_usd).toBe(24);
  });

  test('keyless --selftest passes and detects all 8 planted defect classes with zero network calls', async () => {
    const report = await runPastChatActionsSelftest();
    expect(report.ok).toBe(true);
    expect(report.network_attempts).toBe(0);
    expect(report.checks.length).toBe(8);
    expect(report.checks.every(c => c.pass)).toBe(true);
  });

  test('separate artifact-only offline regrade runs with network_attempts=0 and writes audit + reward artifacts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pca-regrade-'));
    try {
      writeDryRunFixtureRunDir(dir, 'pca-test-regrade');
      const res = await regradeStage0RunDir(dir);
      expect(res.network_attempts).toBe(0);
      expect(res.regrade_cost_usd).toBe(0);
      expect(res.gate.pass).toBe(true);
      expect(res.gate.gbrain_activation_rate).toBe(1);
      expect(res.gate.files_baseline_accuracy).toBe(0.5);
      expect(existsSync(res.paths.reward)).toBe(true);
      expect(existsSync(res.paths.grading)).toBe(true);
      expect(existsSync(res.paths.gate)).toBe(true);
      expect(existsSync(res.paths.auditJson)).toBe(true);
      expect(existsSync(res.paths.auditMarkdown)).toBe(true);

      const cliRes = await runCli(['regrade', '--input', dir, '--json']);
      expect(cliRes.exitCode).toBe(0);
      const parsed = JSON.parse(cliRes.stdout);
      expect(parsed.network_attempts).toBe(0);
      expect(parsed.gate.pass).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Stage-0 gate enforces exact >=50% activation and strictly <75% files baseline boundaries', () => {
    const makeTrial = (id: string, arm: 'gbrain' | 'files', pass: boolean, activated: boolean) => ({
      trial_id: id,
      world_id: 'w1',
      task_id: id,
      arm,
      model: 'gemini:gemini-4-neon',
      infra_error: false,
      unforced_memory_tool_used: activated,
      grade: {
        taskId: id,
        pass,
        checksPassed: pass ? 1 : 0,
        checksTotal: 1,
        partialCredit: pass ? 1 : 0,
        checks: [{ id: 'cross_arm_isolation', pass: true, detail: 'ok' }],
        nearMissViolations: [],
        failureReasons: pass ? [] : ['failed'],
        stateDiff: { collections: {}, totalWrites: 1 },
      },
      reward: {
        binary_pass: pass,
        submission_exists: true,
        build_or_parse_ok: true,
        checks_passed: pass ? 1 : 0,
        checks_total: 1,
        partial_score: pass ? 1 : 0,
      },
    });

    // Exactly 50% activation and 50% (<75%) files accuracy passes
    const borderPass = evaluateStage0Gate([
      makeTrial('g1', 'gbrain', true, true),
      makeTrial('g2', 'gbrain', false, false),
      makeTrial('f1', 'files', true, true),
      makeTrial('f2', 'files', false, true),
    ]);
    expect(borderPass.pass).toBe(true);

    // Exactly 75% (3/4) files baseline fails (must be strictly < 75%)
    const at75 = evaluateStage0Gate([
      makeTrial('g1', 'gbrain', true, true),
      makeTrial('f1', 'files', true, true),
      makeTrial('f2', 'files', true, true),
      makeTrial('f3', 'files', true, true),
      makeTrial('f4', 'files', false, true),
    ]);
    expect(at75.pass).toBe(false);
  });

  test('CLI supports --selftest, resizing, check-world, --stage0 --dry-run-fixtures, and refuses unpaid --stage0', async () => {
    const selftest = await runCli(['--selftest', '--json']);
    expect(selftest.exitCode).toBe(0);
    expect(JSON.parse(selftest.stdout).ok).toBe(true);

    const resizing = await runCli(['resizing', '--discordance', '0.50', '--json']);
    expect(resizing.exitCode).toBe(0);
    expect(JSON.parse(resizing.stdout).worlds).toBe(53);

    const check = await runCli(['check-world', 'eval/data/past-chat-actions-v1/fixture-world.json', '--json']);
    expect(check.exitCode).toBe(0);
    expect(JSON.parse(check.stdout).ok).toBe(true);

    const unpaid = await runCli(['--stage0']);
    expect(unpaid.exitCode).toBe(2);
    expect(unpaid.stderr).toContain('PAID_OPT_IN_REQUIRED');
  });

  test('public preregistration amendment, registry JSON, and changelog contain zero dollar figures and zero org rule IDs', () => {
    const preregMd = readFileSync(join(REPO, 'docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md'), 'utf8');
    const amendmentIdx = preregMd.indexOf('## Amendments');
    const amendmentSection = preregMd.slice(amendmentIdx);
    const registryJson = readFileSync(join(REPO, 'docs/benchmarks/preregistrations.d/past-chat-actions.json'), 'utf8');
    const changelog = readFileSync(join(REPO, 'changelog.d/past-chat-actions-pre-pilot-gst-4414.md'), 'utf8');

    for (const [label, content] of [
      ['amendment', amendmentSection],
      ['registryJson', registryJson],
      ['changelog', changelog],
    ] as const) {
      expect([label, /\$\s*\d/.test(content)]).toEqual([label, false]);
      expect([label, /\bR(?:79|139|152|157|160)\b/.test(content)]).toEqual([label, false]);
    }
    const reg = JSON.parse(registryJson);
    const underTest = reg.experiments[0].models.filter((m: { role: string }) => m.role === 'under-test').map((m: { model: string }) => m.model);
    expect(underTest).toEqual(['claude-opus-5-5', 'gemini-4-neon', 'particle:particle-1']);
    expect(reg.experiments[0].models.some((m: { model: string }) => m.model.includes('gpt-6.2-sol'))).toBe(false);
  });
});

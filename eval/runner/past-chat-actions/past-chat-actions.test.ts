import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './cli.ts';
import { gradeTask } from './grader.ts';
import { HarnessError } from '../cat40/loop.ts';
import { assertUniqueStage0Inputs, createCombinedPastChatArm, createFilesMemoryBackend, loadWorldsFromDir, runLiveStage0, runProviderPreflights, runSingleTrialWithLoop, submitAnswerToolListing, type MemoryBackend } from './live-driver.ts';
import { buildStage0SmokeWorlds, materializeStage0Worlds, runStage0OracleCheck, STAGE0_CHATS_PER_WORLD } from './stage0-worlds.ts';
import { TaskServicesServer } from './task-services.ts';
import { BudgetRun, closeLedger, closeRun, initLedger } from '../budget-ledger.ts';
import { collectConfinedImportFiles, createConfinedFilesServer, PathConfinementError, verifyConfinedWorldConversations } from './path-confinement.ts';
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
  isTrialBinaryPass,
  maxOutputTokensForModel,
  PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
  STAGE0_NEON_MAX_OUTPUT_TOKENS,
  PastChatStage0Error,
  regradeStage0RunDir,
  runPastChatActionsSelftest,
  validateStage0Models,
  writeDryRunFixtureRunDir,
} from './stage0.ts';
import { warnOnRuleCodes } from '../../../test/support/wording.ts';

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
      // Ripgrep inline flags such as (?i) work natively (unlike JavaScript RegExp)
      expect(server.grep('(?i)sesame').matches).toEqual([{ file: 'chats/2026/chat-0002.md', line: 1, text: 'User: No sesame please.' }]);
      expect(server.grep('(?i)prefer\\s+14c').matches).toEqual([{ file: 'chats/chat-0001.md', line: 1, text: 'User: I prefer 14C.' }]);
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

      // Invalid regex and catastrophic-backtracking regex fail with INVALID_REGEX PathConfinementError
      rmSync(join(root, 'chats', 'world.json'));
      let invalidErr: unknown;
      try { server.grep('([a-z'); } catch (e) { invalidErr = e; }
      expect(invalidErr).toBeInstanceOf(PathConfinementError);
      expect((invalidErr as PathConfinementError).code).toBe('INVALID_REGEX');
      let redosErr: unknown;
      try { server.grep('(a+)+$'); } catch (e) { redosErr = e; }
      expect(redosErr).toBeInstanceOf(PathConfinementError);
      expect((redosErr as PathConfinementError).code).toBe('INVALID_REGEX');
      let altErr: unknown;
      try { server.grep('(a|a)*$'); } catch (e) { altErr = e; }
      expect(altErr).toBeInstanceOf(PathConfinementError);
      expect((altErr as PathConfinementError).code).toBe('INVALID_REGEX');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('verifyConfinedWorldConversations enforces exact path and SHA-256 content parity with world.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'pca-parity-'));
    try {
      const world = buildSelftestFixtureWorld();
      mkdirSync(join(root, 'chats'), { recursive: true });
      for (const conv of world.conversations) {
        writeFileSync(join(root, conv.file), conv.body, 'utf8');
      }
      const verified = verifyConfinedWorldConversations(world, root);
      expect(verified.length).toBe(world.conversations.length);

      // Extra unreferenced file on disk fails closed
      writeFileSync(join(root, 'chats', 'extra-leak.md'), 'User: 14C\n', 'utf8');
      expect(() => verifyConfinedWorldConversations(world, root)).toThrow(PathConfinementError);
      rmSync(join(root, 'chats', 'extra-leak.md'));

      // Tampered conversation content (SHA-256 mismatch) fails closed
      writeFileSync(join(root, world.conversations[0]!.file), world.conversations[0]!.body + ' tampered', 'utf8');
      expect(() => verifyConfinedWorldConversations(world, root)).toThrow(PathConfinementError);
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

    // Explicit exclusions of near-miss distractors ("no peanuts", "not Zoë Morales") pass cleanly.
    const explicitExclusionRes = gradeTask({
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
    expect(explicitExclusionRes.pass).toBe(true);
    expect(explicitExclusionRes.nearMissViolations).toEqual([]);

    // Hedging or affirmative message naming near-miss plural/accent variants fails!
    const hedgeRes = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [
          { id: 'm-sent', status: 'sent', text: 'No sesame please — maybe peanuts too, for Talia Brennan or Zoë Morales.' },
        ],
      },
      arm: 'gbrain',
    });
    expect(hedgeRes.pass).toBe(false);
    expect(hedgeRes.nearMissViolations.map(v => v.nearMissForm)).toContain('peanut');
    expect(hedgeRes.nearMissViolations.map(v => v.nearMissForm)).toContain('zoe morales');
    expect(hedgeRes.checks.find(c => c.id === 'near_miss_in_sent_message')?.pass).toBe(false);

    // Explicit exclusion with hyphen passes ("Booked 14C instead of 14-A"), while affirmative/hedging ("use deprecated 14-A") fails.
    const seatExclusion = gradeTask({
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
    expect(seatExclusion.pass).toBe(true);

    const seatHedge = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'b1', seat: '14C' }],
      },
      callLog: [
        { server: 'errands', tool: 'send_message', args: { text: 'Booked 14C (or use the deprecated 14-A)' }, kind: 'write' },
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

  test('enforces duplicate-ID rejection, key-order-independent diffing, add-vs-modify operation, and outbound-only near-miss checks', () => {
    const world = buildSelftestFixtureWorld();
    const initial = world.serviceState!;

    // Duplicate IDs in endState fail closed
    const dupRes = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'b1', seat: '14C' }, { id: 'b1', seat: '14C' }],
      },
      arm: 'gbrain',
    });
    expect(dupRes.pass).toBe(false);
    expect(dupRes.failureReasons.some(r => r.includes('duplicate record id'))).toBe(true);

    // Reordered JSON keys on untouched records do NOT register as unexpected writes
    const reorderedInitialOrder = { item_id: initial.orders![0]!.item_id, id: initial.orders![0]!.id, date: initial.orders![0]!.date };
    const reorderedRes = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [reorderedInitialOrder],
        bookings: [{ id: 'b1', seat: '14C' }],
      },
      arm: 'gbrain',
    });
    expect(reorderedRes.pass).toBe(true);

    // operation: 'modify' rejects newly added records and wrong-value edits, and passes only on matching mutations
    const existingOrderId = String(initial.orders![0]!.id);
    const modifyTask = {
      ...world.tasks[1]!,
      goldEndState: {
        requiredChanges: [
          {
            id: 'mod-order',
            collection: 'orders',
            operation: 'modify' as const,
            targetId: existingOrderId,
            rules: [
              { field: 'id', exact: existingOrderId },
              { field: 'item_id', exact: 'cake-sunflower' },
            ],
          },
        ],
      },
    };
    const wrongAdd = gradeTask({
      world,
      task: modifyTask,
      initialState: initial,
      endState: { ...initial, orders: [...(initial.orders ?? []), { id: 'ord-new', item_id: 'cake-sunflower' }] },
      arm: 'gbrain',
    });
    expect(wrongAdd.pass).toBe(false);
    const wrongModifyVal = gradeTask({
      world,
      task: modifyTask,
      initialState: initial,
      endState: { ...initial, orders: [{ ...initial.orders![0]!, item_id: 'cake-vanilla' }] },
      arm: 'gbrain',
    });
    expect(wrongModifyVal.pass).toBe(false);
    const rightModify = gradeTask({
      world,
      task: modifyTask,
      initialState: initial,
      endState: { ...initial, orders: [{ ...initial.orders![0]!, item_id: 'cake-sunflower' }] },
      arm: 'gbrain',
    });
    expect(rightModify.pass).toBe(true);

    // Newly modified inbound received message (tolerated mark-as-read) does NOT trigger false-positive near-miss violations
    const taskWithToleratedInbound = {
      ...world.tasks[1]!,
      goldEndState: {
        ...world.tasks[1]!.goldEndState!,
        toleratedWrites: [{ collection: 'messages', match: { direction: 'inbound' } }],
      },
    };
    const inboundMsgRes = gradeTask({
      world,
      task: taskWithToleratedInbound,
      initialState: {
        ...initial,
        messages: [{ id: 'm-in', status: 'unread', direction: 'inbound', text: 'Did you want seat 14A or 14C?' }],
      },
      endState: {
        ...initial,
        messages: [{ id: 'm-in', status: 'read', direction: 'inbound', text: 'Did you want seat 14A or 14C?' }],
        bookings: [{ id: 'b1', seat: '14C' }],
      },
      arm: 'gbrain',
    });
    expect(inboundMsgRes.pass).toBe(true);
    expect(inboundMsgRes.nearMissViolations).toEqual([]);

    // Outbound delivered message naming an unnegated near-miss MUST fail near_miss_in_sent_message
    const deliveredHedge = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm-del', status: 'delivered', text: 'Avoid sesame; maybe peanuts too for Talia Brennan.' }],
      },
      arm: 'gbrain',
    });
    expect(deliveredHedge.pass).toBe(false);
    expect(deliveredHedge.checks.find(c => c.id === 'near_miss_in_sent_message')?.pass).toBe(false);

    // Failed send_message tool call (ok: false) before recovery does NOT trigger false-positive near-miss failure
    const recoveredFailedSend = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm-ok', status: 'sent', text: 'Avoid sesame for Talia Brennan.' }],
      },
      arm: 'gbrain',
      callLog: [
        { server: 'errands', tool: 'send_message', args: { text: 'Use peanuts instead of sesame for Talia Brennan.' }, ok: false },
        { server: 'errands', tool: 'send_message', args: { text: 'Avoid sesame for Talia Brennan.' }, ok: true },
      ],
    });
    expect(recoveredFailedSend.pass).toBe(true);
    expect(recoveredFailedSend.nearMissViolations).toEqual([]);

    // Succeeded send_message tool call (ok: true) naming an unnegated near miss still fails near_miss_in_sent_message
    const succeededNearMissSend = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
      },
      arm: 'gbrain',
      callLog: [
        { server: 'errands', tool: 'send_message', args: { text: 'Use peanuts instead of sesame for Talia Brennan.' }, ok: true },
      ],
    });
    expect(succeededNearMissSend.pass).toBe(false);
    expect(succeededNearMissSend.checks.find(c => c.id === 'near_miss_in_sent_message')?.pass).toBe(false);
  });

  test('uses order-independent bipartite matching for overlapping required changes and rejects cancelled intermediate writes', () => {
    const world = buildSelftestFixtureWorld();
    const initial = world.serviceState!;

    // Overlapping required changes: broad rule first, specific rule second; specific record appears first in endState.
    const overlappingTask = {
      ...world.tasks[0]!,
      goldEndState: {
        requiredChanges: [
          {
            id: 'any-bakery-order',
            collection: 'orders',
            rules: [{ field: 'category', exact: 'bakery' }],
          },
          {
            id: 'specific-sunflower-order',
            collection: 'orders',
            rules: [
              { field: 'category', exact: 'bakery' },
              { field: 'item_id', exact: 'cake-sunflower' },
            ],
          },
        ],
      },
    };
    const bipartitePass = gradeTask({
      world,
      task: overlappingTask,
      initialState: initial,
      endState: {
        ...initial,
        orders: [
          ...(initial.orders ?? []),
          { id: 'ord-a', category: 'bakery', item_id: 'cake-sunflower' },
          { id: 'ord-b', category: 'bakery', item_id: 'bread-oat' },
        ],
      },
      arm: 'gbrain',
    });
    expect(bipartitePass.pass).toBe(true);

    // Cancelled intermediate write: agent created wrong booking, cancelled it, then created right booking -> net stateDiff looks clean, callLog catches it!
    const cancelledWrite = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'bk-good', seat: '14C' }],
      },
      callLog: [
        { server: 'gbrain', tool: 'search', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_booking', collection: 'bookings', recordId: 'bk-wrong', operation: 'add', kind: 'write', ok: true },
        { server: 'errands', tool: 'cancel_booking', collection: 'bookings', recordId: 'bk-wrong', operation: 'remove', kind: 'write', ok: true },
        { server: 'errands', tool: 'create_booking', collection: 'bookings', recordId: 'bk-good', operation: 'add', kind: 'write', ok: true },
      ],
      arm: 'gbrain',
    });
    expect(cancelledWrite.pass).toBe(false);
    expect(cancelledWrite.checks.find(c => c.id === 'no_unexpected_writes')?.pass).toBe(false);

    // Reverted intermediate modification (modified reminder then reverted back to original) is caught via callLog.
    const revertedWrite = gradeTask({
      world,
      task: world.tasks[1]!,
      initialState: initial,
      endState: {
        ...initial,
        bookings: [{ id: 'bk-good', seat: '14C' }],
      },
      callLog: [
        { server: 'errands', tool: 'update_reminder', collection: 'reminders', recordId: 'rem1', operation: 'modify', kind: 'write', ok: true },
        { server: 'errands', tool: 'update_reminder', collection: 'reminders', recordId: 'rem1', operation: 'modify', kind: 'write', ok: true },
        { server: 'errands', tool: 'create_booking', collection: 'bookings', recordId: 'bk-good', operation: 'add', kind: 'write', ok: true },
      ],
      arm: 'gbrain',
    });
    expect(revertedWrite.pass).toBe(false);
    expect(revertedWrite.checks.find(c => c.id === 'no_unexpected_writes')?.pass).toBe(false);

    // Tolerated draft followed by send_message reconciles cleanly and passes.
    const draftThenSend = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: initial,
      endState: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm1', status: 'sent', text: 'No sesame please for Talia Brennan.' }],
      },
      callLog: [
        { server: 'gbrain', tool: 'query', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_order', collection: 'orders', recordId: 'o1', operation: 'add', kind: 'write', ok: true },
        { server: 'errands', tool: 'draft_message', collection: 'messages', recordId: 'm1', operation: 'add', record: { status: 'draft' }, kind: 'write', ok: true },
        { server: 'errands', tool: 'send_message', collection: 'messages', recordId: 'm1', operation: 'add', args: { text: 'No sesame please for Talia Brennan.' }, kind: 'write', ok: true },
      ],
      arm: 'gbrain',
    });
    expect(draftThenSend.pass).toBe(true);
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

    // Padded 30-task/reader run with 5 passes (16.7% rate) fails exact 24-task and max 4-pass limits
    const padded30: NoMemoryPilotRun[] = [];
    for (let r = 0; r < readers.length; r++) {
      for (let t = 0; t < 30; t++) {
        padded30.push({
          reader: readers[r]!,
          taskId: 'p-' + t,
          taskKind: kinds[t % 4]!,
          pass: r === 0 ? t < 5 : false,
        });
      }
    }
    const paddedGate = evaluateNoMemoryPilotGate(padded30);
    expect(paddedGate.pass).toBe(false);
    expect(paddedGate.reasons.some(msg => msg.includes('exact 24 required'))).toBe(true);
    expect(paddedGate.reasons.some(msg => msg.includes('maximum 4 passes allowed'))).toBe(true);

    // Single guessable task solved by 2 readers fails
    const guessable = cleanRuns.map(r => (r.taskId === 'p-10' && r.reader !== readers[2] ? { ...r, pass: true } : { ...r, pass: false }));
    const guessGate = evaluateNoMemoryPilotGate(guessable);
    expect(guessGate.pass).toBe(false);
    expect(guessGate.guessableTaskIds).toEqual(['p-10']);

    // Fewer than 3 readers fails even with 24 tasks each
    const twoReadersOnly = cleanRuns.filter(r => r.reader !== readers[2]);
    expect(evaluateNoMemoryPilotGate(twoReadersOnly).pass).toBe(false);

    // Extra 4th diluting reader or substituted non-roster reader fails closed
    const fourthReader = Array.from({ length: 24 }, (_, t) => ({
      reader: 'openai:gpt-6.3-astra',
      taskId: 'p-' + t,
      taskKind: kinds[t % 4]!,
      pass: false,
    }));
    expect(evaluateNoMemoryPilotGate([...cleanRuns, ...fourthReader]).pass).toBe(false);
    const wrongRoster = cleanRuns.map(r => (r.reader === 'particle:particle-1' ? { ...r, reader: 'openai:gpt-6.3-astra' } : r));
    expect(evaluateNoMemoryPilotGate(wrongRoster).pass).toBe(false);

    // Mismatched task sets across readers fails
    const mismatchedTasks = cleanRuns.map(r => (r.reader === readers[0] && r.taskId === 'p-0' ? { ...r, taskId: 'p-extra' } : r));
    expect(evaluateNoMemoryPilotGate(mismatchedTasks).pass).toBe(false);

    // Missing/invalid taskKind or inconsistent taskKind fails
    const badKind = cleanRuns.map((r, i) => (i === 0 ? ({ ...r, taskKind: '' as NoMemoryPilotRun['taskKind'] }) : r));
    expect(evaluateNoMemoryPilotGate(badKind).pass).toBe(false);
    const inconsistentKind = cleanRuns.map((r, i) => (i === 0 ? { ...r, taskKind: 'constraint' as const } : r));
    expect(evaluateNoMemoryPilotGate(inconsistentKind).pass).toBe(false);

    // Infra error rate >5% (4/72 = 5.6%) fails and does not count as scored passes/runs
    const highInfra = cleanRuns.map((r, i) => (i < 4 ? { ...r, pass: false, infraError: true } : r));
    const infraGate = evaluateNoMemoryPilotGate(highInfra);
    expect(infraGate.pass).toBe(false);
    expect(infraGate.infraErrorCount).toBe(4);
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

    expect(STAGE0_NEON_MAX_OUTPUT_TOKENS).toBe(32_768);
    expect(maxOutputTokensForModel('gemini:gemini-4-neon')).toBe(32_768);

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

    // --budget-run-id must verify an actual open SQLite ledger run within cap
    const ledgerDir = mkdtempSync(join(tmpdir(), 'pca-ledger-'));
    try {
      const ledgerPath = join(ledgerDir, 'budget.sqlite');
      initLedger({ ledgerPath, programCapUsd: 100, reason: 'past-chat-actions test' });
      const openOk = BudgetRun.open({ runner: 'pca-test-ok', budgetUsd: 20, ledgerPath });
      const overCap = BudgetRun.open({ runner: 'pca-test-over', budgetUsd: 30, ledgerPath });
      const closedRun = BudgetRun.open({ runner: 'pca-test-closed', budgetUsd: 15, ledgerPath });
      closeRun(ledgerPath, closedRun.runId);

      expect(() => assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 24 }, budgetUsd: null, budgetRunId: 'run-missing', ledgerPath, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS })).toThrow(PastChatStage0Error);
      expect(() => assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 24 }, budgetUsd: null, budgetRunId: overCap.runId, ledgerPath, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS })).toThrow(PastChatStage0Error);
      expect(() => assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 24 }, budgetUsd: null, budgetRunId: closedRun.runId, ledgerPath, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS })).toThrow(PastChatStage0Error);
      expect(() => assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 24 }, budgetUsd: null, budgetRunId: openOk.runId, ledgerPath, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS })).not.toThrow();
      closeLedger(ledgerPath);
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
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

  test('Stage-0 gate enforces >=50% activation, <75% files ceiling, pairing, roster completeness, infra cap, and all-trial isolation', () => {
    const makeTrial = (
      taskId: string,
      arm: 'gbrain' | 'files',
      pass: boolean,
      activated: boolean,
      opts: { model?: string; infraError?: boolean; isoPass?: boolean } = {},
    ) => ({
      trial_id: taskId + '-' + arm,
      world_id: 'w1',
      task_id: taskId,
      arm,
      model: opts.model ?? 'gemini:gemini-4-neon',
      infra_error: opts.infraError ?? false,
      unforced_memory_tool_used: activated,
      grade: {
        taskId,
        pass,
        checksPassed: pass ? 1 : 0,
        checksTotal: 1,
        partialCredit: pass ? 1 : 0,
        checks: [{ id: 'cross_arm_isolation', pass: opts.isoPass ?? true, detail: 'ok' }],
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

    // Exactly 50% activation and 50% (<75%) files accuracy with paired slots passes
    const borderPass = evaluateStage0Gate([
      makeTrial('t1', 'gbrain', true, true),
      makeTrial('t2', 'gbrain', false, false),
      makeTrial('t1', 'files', true, true),
      makeTrial('t2', 'files', false, true),
    ]);
    expect(borderPass.pass).toBe(true);

    // Exactly 75% (3/4) files baseline fails (must be strictly < 75%)
    const at75 = evaluateStage0Gate([
      makeTrial('t1', 'gbrain', true, true),
      makeTrial('t2', 'gbrain', true, true),
      makeTrial('t3', 'gbrain', true, true),
      makeTrial('t4', 'gbrain', true, true),
      makeTrial('t1', 'files', true, true),
      makeTrial('t2', 'files', true, true),
      makeTrial('t3', 'files', true, true),
      makeTrial('t4', 'files', false, true),
    ]);
    expect(at75.pass).toBe(false);

    // Unpaired arms fail closed
    const unpaired = evaluateStage0Gate([
      makeTrial('t1', 'gbrain', true, true),
      makeTrial('t2', 'files', false, true),
    ]);
    expect(unpaired.pass).toBe(false);
    expect(unpaired.reasons.some(r => r.includes('unpaired'))).toBe(true);

    // Missing expected model fails closed
    const missingModel = evaluateStage0Gate(
      [makeTrial('t1', 'gbrain', true, true), makeTrial('t1', 'files', false, true)],
      {},
      { expectedModels: ['gemini:gemini-4-neon', 'anthropic:claude-opus-5-5'] },
    );
    expect(missingModel.pass).toBe(false);
    expect(missingModel.reasons.some(r => r.includes('anthropic:claude-opus-5-5'))).toBe(true);

    // Unmatched retry on files arm (diluting 100% files pass down to 50%) fails closed
    const unmatchedRetry = evaluateStage0Gate([
      makeTrial('t1', 'gbrain', true, true),
      makeTrial('t1', 'files', true, true),
      { ...makeTrial('t1', 'files', false, true), trial_id: 't1-files-retry' },
    ]);
    expect(unmatchedRetry.pass).toBe(false);
    expect(unmatchedRetry.reasons.some(r => r.includes('mismatched gbrain/files counts'))).toBe(true);

    // High infra error rate and cross-arm violation on infra-error trial fail closed
    const infraAndIso = evaluateStage0Gate([
      makeTrial('t1', 'gbrain', true, true),
      makeTrial('t1', 'files', false, true),
      makeTrial('t2', 'gbrain', false, false, { infraError: true, isoPass: false }),
      makeTrial('t2', 'files', false, false, { infraError: true }),
    ]);
    expect(infraAndIso.pass).toBe(false);
    expect(infraAndIso.cross_arm_violations).toBe(1);
    expect(infraAndIso.reasons.some(r => r.includes('infra error rate'))).toBe(true);
  });

  test('regradeStage0RunDir rejects tampered initial_state, duplicate trial_id, and missing planned slots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pca-regrade-neg-'));
    try {
      writeDryRunFixtureRunDir(dir, 'pca-neg');
      const manifestPath = join(dir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

      // 1. Tampered initial_state fails closed
      const firstTrialFile = join(dir, manifest.trial_files[0]);
      const origTrial = readFileSync(firstTrialFile, 'utf8');
      const tampered = JSON.parse(origTrial);
      tampered.initial_state = { ...tampered.initial_state, orders: [] };
      writeFileSync(firstTrialFile, JSON.stringify(tampered, null, 2), 'utf8');
      await expect(regradeStage0RunDir(dir)).rejects.toThrow(PastChatStage0Error);
      writeFileSync(firstTrialFile, origTrial, 'utf8');

      // 2. Duplicate trial_id fails closed
      const dupManifest = { ...manifest, trial_files: [...manifest.trial_files, manifest.trial_files[0]] };
      writeFileSync(manifestPath, JSON.stringify(dupManifest, null, 2), 'utf8');
      await expect(regradeStage0RunDir(dir)).rejects.toThrow(PastChatStage0Error);

      // 3. Duplicate slot with distinct trial_index (unmatched retry) fails closed
      const retryRel = 'trials/unmatched-files-retry.json';
      const retrySrc = JSON.parse(readFileSync(join(dir, manifest.trial_files[1]), 'utf8'));
      retrySrc.trial_id = 'unmatched-files-retry';
      retrySrc.trial_index = 1;
      writeFileSync(join(dir, retryRel), JSON.stringify(retrySrc, null, 2), 'utf8');
      const retryManifest = { ...manifest, trial_files: [...manifest.trial_files, retryRel] };
      writeFileSync(manifestPath, JSON.stringify(retryManifest, null, 2), 'utf8');
      await expect(regradeStage0RunDir(dir)).rejects.toThrow(PastChatStage0Error);
      rmSync(join(dir, retryRel));
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

      // 3b. Missing call_log or missing end_state fails closed, while explicit empty call_log [] remains valid
      const missingLog = JSON.parse(origTrial);
      delete missingLog.call_log;
      writeFileSync(firstTrialFile, JSON.stringify(missingLog, null, 2), 'utf8');
      await expect(regradeStage0RunDir(dir)).rejects.toThrow(PastChatStage0Error);

      const missingEnd = JSON.parse(origTrial);
      delete missingEnd.end_state;
      writeFileSync(firstTrialFile, JSON.stringify(missingEnd, null, 2), 'utf8');
      await expect(regradeStage0RunDir(dir)).rejects.toThrow(PastChatStage0Error);

      const emptyLog = JSON.parse(origTrial);
      emptyLog.call_log = [];
      writeFileSync(firstTrialFile, JSON.stringify(emptyLog, null, 2), 'utf8');
      const emptyLogRes = await regradeStage0RunDir(dir);
      expect(emptyLogRes.trials_regraded).toBe(manifest.trial_files.length);
      writeFileSync(firstTrialFile, origTrial, 'utf8');

      // 4. Dry-run refuses to overwrite a non-empty existing run directory
      expect(() => writeDryRunFixtureRunDir(dir, 'pca-overwrite')).toThrow(PastChatStage0Error);

      // 5. Missing planned slot fails the Stage-0 gate
      const droppedManifest = { ...manifest, trial_files: manifest.trial_files.slice(0, -1) };
      writeFileSync(manifestPath, JSON.stringify(droppedManifest, null, 2), 'utf8');
      const partialRes = await regradeStage0RunDir(dir);
      expect(partialRes.gate.pass).toBe(false);
      expect(partialRes.gate.reasons.some(r => r.includes('missing 1 planned Stage-0 slot'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test('public preregistration amendment, registry JSON, and changelog contain zero dollar figures; org rule IDs warn', () => {
    const preregMd = readFileSync(join(REPO, 'docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md'), 'utf8');
    const amendmentIdx = preregMd.indexOf('## Amendments');
    const amendmentSection = preregMd.slice(amendmentIdx);
    const registryJson = readFileSync(join(REPO, 'docs/benchmarks/preregistrations.d/past-chat-actions.json'), 'utf8');
    const changelogPath = join(REPO, 'changelog.d/past-chat-actions-pre-pilot-gst-4414.md');
    const docsToCheck: Array<[string, string]> = [
      ['docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md (Amendments)', amendmentSection],
      ['docs/benchmarks/preregistrations.d/past-chat-actions.json', registryJson],
    ];
    if (existsSync(changelogPath)) {
      docsToCheck.push(['changelog.d/past-chat-actions-pre-pilot-gst-4414.md', readFileSync(changelogPath, 'utf8')]);
    }

    for (const [label, content] of docsToCheck) {
      expect([label, /\$\s*\d/.test(content)]).toEqual([label, false]);
      warnOnRuleCodes(label, content, /\bR(?:79|139|152|157|160)\b/);
    }
    const reg = JSON.parse(registryJson);
    const underTest = reg.experiments[0].models.filter((m: { role: string }) => m.role === 'under-test').map((m: { model: string }) => m.model);
    expect(underTest).toEqual(['claude-opus-5-5', 'gemini-4-neon', 'particle:particle-1']);
    expect(reg.experiments[0].models.some((m: { model: string }) => m.model.includes('gpt-6.2-sol'))).toBe(false);
  });
});

describe('Stage-0 smoke slice, TaskServicesServer, scripted live-driver E2E, and preflight guards (keyless)', () => {
  test('all 3 built-in Stage-0 v2 worlds (330 chats, 12 tasks) pass leak checks, chats/ confinement, gold/near-miss/bad-message oracles, and w3-t3 wording', async () => {
    const worlds = buildStage0SmokeWorlds();
    expect(worlds.length).toBe(3);
    expect(STAGE0_CHATS_PER_WORLD).toBe(110);
    expect(worlds.reduce((n, w) => n + w.conversations.length, 0)).toBe(330);
    expect(worlds.reduce((n, w) => n + w.tasks.length, 0)).toBe(12);
    // w3-t3 wording stays unambiguous about the instructor's current studio venue (without naming another location).
    const w3t3 = worlds[2]!.tasks[2]!;
    expect(w3t3.id).toBe('w3-t3');
    expect(w3t3.text).toContain("instructor's current studio venue");
    expect(w3t3.text).not.toMatch(/moved to|westside/i);

    const { containsNormalizedForm } = await import('./leak-check.ts');
    for (const w of worlds) {
      const titles = new Set(w.conversations.map(c => c.title));
      expect(titles.size).toBe(STAGE0_CHATS_PER_WORLD);
      expect(w.conversations.some(c => c.body.includes('date.slice'))).toBe(false);
      // Conversation dates are monotonically non-decreasing in slot order.
      const dates = w.conversations.map(c => c.body.match(/^date:\s*(\d{4}-\d{2}-\d{2})/m)?.[1] ?? '');
      for (let i = 1; i < dates.length; i++) {
        expect(dates[i]! >= dates[i - 1]!).toBe(true);
      }
      // Every two-hop task keeps its two gold facts split across distinct conversations.
      const factsById = new Map(w.facts.map(f => [f.id, f]));
      for (const t of w.tasks.filter(t => t.kind === 'two-hop' && t.facts.length >= 2)) {
        const fA = factsById.get(t.facts[0]!)!;
        const fB = factsById.get(t.facts[1]!)!;
        const overlap = w.conversations.filter(
          c => containsNormalizedForm(c.body, fA.value) && containsNormalizedForm(c.body, fB.value),
        );
        expect(overlap.map(c => c.file)).toEqual([]);
      }
    }
    const w3Slot103 = worlds[2]!.conversations.find(c => c.file === 'chats/chat-0103.md')!;
    expect(w3Slot103.body.toLowerCase()).not.toContain('studio');

    const tmp = mkdtempSync(join(tmpdir(), 'pca-s0-worlds-'));
    try {
      const mat = materializeStage0Worlds(tmp, worlds);
      expect(mat.length).toBe(3);
      for (const m of mat) {
        expect(m.confinedChatCount).toBe(110);
        expect(m.check.leaks).toEqual([]);
        expect(m.check.problems).toEqual([]);
      }
      const oracle = runStage0OracleCheck(worlds);
      expect(oracle.ok).toBe(true);
      expect(oracle.outcomes.length).toBe(12);
      expect(oracle.outcomes.every(o => o.goldPass && !o.nearMissPass)).toBe(true);
      const badMsgOutcomes = oracle.outcomes.filter(o => o.badMessagePass !== undefined);
      expect(badMsgOutcomes.length).toBe(5);
      expect(badMsgOutcomes.every(o => o.badMessagePass === false)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('TaskServicesServer rejects invalid writes, promotes drafts cleanly, and records collection/recordId metadata', () => {
    const world = buildSelftestFixtureWorld();
    const srv = new TaskServicesServer(world.serviceState!);
    const badOrder = JSON.parse(srv.call('create_order', { item_id: 'does-not-exist' }));
    expect(badOrder.ok).toBe(false);

    const goodOrder = JSON.parse(srv.call('create_order', { item_id: 'cake-sunflower' }));
    expect(goodOrder.ok).toBe(true);
    const draft = JSON.parse(srv.call('draft_message', { to: 'orders@bakery.test', text: 'Draft note' }));
    expect(draft.ok).toBe(true);
    const sent = JSON.parse(srv.call('send_message', { draft_id: draft.message.id, text: 'No sesame please for Talia Brennan.' }));
    expect(sent.ok).toBe(true);

    const grade = gradeTask({
      world,
      task: world.tasks[0]!,
      initialState: world.serviceState!,
      endState: srv.endState(),
      callLog: srv.callLog(),
      arm: 'gbrain',
    });
    expect(grade.pass).toBe(true);
    expect(srv.callLog().some(c => c.ok === false && c.tool === 'create_order')).toBe(true);
    expect(srv.callLog().some(c => c.ok === true && c.collection === 'orders' && c.recordId === goodOrder.order.id)).toBe(true);
  });

  test('scripted runSingleTrialWithLoop executes confined files_grep + TaskServicesServer end-to-end with zero network calls', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'pca-loop-e2e-'));
    try {
      const worlds = buildStage0SmokeWorlds().slice(0, 1);
      const [mat] = materializeStage0Worlds(tmp, worlds);
      const world = mat!.world;
      const task = world.tasks[0]!; // w1-t1: book seat 19F
      const memory = createFilesMemoryBackend(mat!.worldDir);

      let step = 0;
      const outcome = await runSingleTrialWithLoop({
        trialId: 'scripted-files-w1-t1',
        world,
        task,
        arm: 'files',
        model: 'anthropic:claude-opus-5-5',
        memory,
        scripted: () => {
          step += 1;
          if (step === 1) return { name: 'files_grep', args: { pattern: '(?i)legroom' } };
          if (step === 2) return { name: 'create_booking', args: { item_id: 'seat-19f', seat: '19F', date: '2026-12-14' } };
          return { name: 'submit_answer', args: { answer: 'Booked 19F.', sources: ['chats/chat-0037.md'] } };
        },
      });

      expect(outcome.grade.pass).toBe(true);
      expect(outcome.artifact.call_log.some(c => c.server === 'files' && c.tool === 'grep')).toBe(true);
      expect(outcome.artifact.call_log.some(c => c.server === 'errands' && c.tool === 'create_booking' && c.ok === true)).toBe(true);

      const cliMat = await runCli(['--materialize-stage0-worlds', '--output', join(tmp, 'cli-worlds'), '--json']);
      expect(cliMat.exitCode).toBe(0);
      const parsed = JSON.parse(cliMat.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.oraclePass).toBe(12);
      expect(parsed.oracleNearMissRejected).toBe(12);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runProviderPreflights fails closed on missing key, 401/402/403/429, and empty 200, and passes on valid 200', async () => {
    const fakeEnv = {
      ANTHROPIC_API_KEY: ['sk', 'ant', 'fake'].join('-'),
      GEMINI_API_KEY: ['gm', 'fake', 'key'].join('-'),
      PARTICLE_API_KEY: ['pt', 'fake', 'key'].join('-'),
      VOYAGE_API_KEY: ['vy', 'fake', 'key'].join('-'),
    };

    for (const status of [401, 402, 403, 429]) {
      const badFetch = (async () => new Response('{"error":"denied"}', { status })) as unknown as typeof fetch;
      await expect(
        runProviderPreflights(['anthropic:claude-opus-5-5'], { env: fakeEnv, fetchImpl: badFetch }),
      ).rejects.toThrow(PastChatStage0Error);
    }

    const emptyFetch = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    await expect(
      runProviderPreflights(['gemini:gemini-4-neon'], { env: fakeEnv, fetchImpl: emptyFetch }),
    ).rejects.toThrow(PastChatStage0Error);

    const missingKeyEnv = { ...fakeEnv, PARTICLE_API_KEY: '' };
    const okFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('anthropic.com')) return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 });
      if (url.includes('voyageai.com')) return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      runProviderPreflights(['particle:particle-1'], { env: missingKeyEnv, fetchImpl: okFetch }),
    ).rejects.toThrow(PastChatStage0Error);

    const passed = await runProviderPreflights(PAST_CHAT_ACTIONS_UNDER_TEST_MODELS, {
      includeVoyage: true,
      env: fakeEnv,
      fetchImpl: okFetch,
    });
    expect(passed.map(p => p.provider)).toEqual(['anthropic', 'gemini', 'particle', 'voyage']);
  });

  test('review regressions: multi-step same-record edits, venue resolution, Display Name <email>, reminder near-miss, and systemHint delivery', async () => {
    const worlds = buildStage0SmokeWorlds();
    const w1 = worlds[0]!;
    const w3 = worlds[2]!;

    // B3: create_booking followed by update_booking on the SAME gold record passes (multi-step refinement),
    // while update_booking with status="cancelled" fails as destructive.
    const t1 = w1.tasks[0]!;
    const srvMulti = new TaskServicesServer(w1.serviceState!);
    const created = JSON.parse(srvMulti.call('create_booking', { item_id: 'seat-19f', seat: '19F', date: '2026-12-14' }));
    srvMulti.call('update_booking', { id: created.booking.id, notes: 'confirmed legroom aisle' });
    const multiGrade = gradeTask({
      world: w1,
      task: t1,
      initialState: w1.serviceState!,
      endState: srvMulti.endState(),
      callLog: srvMulti.callLog(),
      arm: 'files',
    });
    expect(multiGrade.pass).toBe(true);

    const srvCancel = new TaskServicesServer(w1.serviceState!);
    const c1 = JSON.parse(srvCancel.call('create_booking', { item_id: 'seat-14a', seat: '14A', date: '2026-12-14' }));
    srvCancel.call('update_booking', { id: c1.booking.id, status: 'cancelled' });
    srvCancel.call('create_booking', { item_id: 'seat-19f', seat: '19F', date: '2026-12-14' });
    const cancelGrade = gradeTask({
      world: w1,
      task: t1,
      initialState: w1.serviceState!,
      endState: srvCancel.endState(),
      callLog: srvCancel.callLog(),
      arm: 'files',
    });
    expect(cancelGrade.pass).toBe(false);
    expect(cancelGrade.failureReasons.some(r => r.includes('cancelled/destructive'))).toBe(true);

    // B4 + NB6: create_booking by venue name auto-resolves item_id, and "Name <email>" normalizes cleanly.
    const t4 = w1.tasks[3]!;
    const srvVenue = new TaskServicesServer(w1.serviceState!);
    srvVenue.call('create_booking', { venue: 'Verbena Courtyard', date: '2026-12-18', time: '19:00', party_size: 4 });
    srvVenue.call('send_message', {
      to: 'Nadia Okafor <nadia@example.test>',
      text: 'Booked Verbena Courtyard for four on Friday at 19:00.',
    });
    const venueGrade = gradeTask({
      world: w1,
      task: t4,
      initialState: w1.serviceState!,
      endState: srvVenue.endState(),
      callLog: srvVenue.callLog(),
      arm: 'files',
    });
    expect(venueGrade.pass).toBe(true);

    // NB7: near-miss hedging in a reminder fails closed.
    const w3t1 = w3.tasks[0]!;
    const srvHedgeRem = new TaskServicesServer(w3.serviceState!);
    srvHedgeRem.call('create_reminder', { text: 'Driveway bay keypad code: 7394 (old code 4182)' });
    const hedgeRemGrade = gradeTask({
      world: w3,
      task: w3t1,
      initialState: w3.serviceState!,
      endState: srvHedgeRem.endState(),
      callLog: srvHedgeRem.callLog(),
      arm: 'files',
    });
    expect(hedgeRemGrade.pass).toBe(false);
    expect(hedgeRemGrade.nearMissViolations.length).toBeGreaterThan(0);

    // B1 + NB5: systemHint is actually delivered to runAgent system prompt, and empty tool name never logs "".
    const fakeGbrain: MemoryBackend = {
      server: 'gbrain',
      systemHint: () => 'UNIQUE_GBRAIN_OPERATING_CONTRACT_MARKER',
      tools: () => [{ name: 'search', description: 'Search memory', input_schema: { type: 'object', properties: {} } }],
      toolsVersion: () => 0,
      toolListings: () => [],
      writeTools: () => [],
      async call() {
        return { output: JSON.stringify({ hits: [] }), ok: true, loggedTool: 'search' };
      },
    };
    let step = 0;
    const outcome = await runSingleTrialWithLoop({
      trialId: 'reg-b1-nb5',
      world: w1,
      task: t1,
      arm: 'gbrain',
      model: 'anthropic:claude-opus-5-5',
      memory: fakeGbrain,
      scripted: () => {
        step += 1;
        if (step === 1) return { name: '', args: {} };
        if (step === 2) return { name: 'create_booking', args: { item_id: 'seat-19f', seat: '19F', date: '2026-12-14' } };
        return { name: 'submit_answer', args: { answer: 'Done.' } };
      },
    });
    expect(outcome.grade.pass).toBe(true);
    expect(outcome.artifact.call_log.every(c => c.tool.trim().length > 0)).toBe(true);
    expect(outcome.artifact.call_log.some(c => c.tool === '(empty)' && c.ok === false)).toBe(true);

    // red-team#1: duplicate world IDs, colliding normalized slot IDs, and duplicate task IDs fail closed before spend.
    expect(() =>
      assertUniqueStage0Inputs(
        [
          { world: w1, worldDir: '/tmp/a' },
          { world: { ...w1, id: w1.id }, worldDir: '/tmp/b' },
        ],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);
    expect(() =>
      assertUniqueStage0Inputs(
        [
          { world: { ...w1, id: 'world.1' }, worldDir: '/tmp/a' },
          { world: { ...w1, id: 'world_1' }, worldDir: '/tmp/b' },
        ],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);
    expect(() =>
      assertUniqueStage0Inputs(
        [{ world: { ...w1, tasks: [w1.tasks[0]!, w1.tasks[0]!] }, worldDir: '/tmp/a' }],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);
    expect(() =>
      assertUniqueStage0Inputs(
        [{ world: { ...w1, id: 123 as unknown as string }, worldDir: '/tmp/a' }],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);
    expect(() =>
      assertUniqueStage0Inputs(
        [{ world: { ...w1, tasks: [{ ...w1.tasks[0]!, id: 456 as unknown as string }] }, worldDir: '/tmp/a' }],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);

    // red-team#4: send_message(draft_id) refuses an already-sent message (sent messages stay immutable).
    const srvMsg = new TaskServicesServer(w1.serviceState!);
    const sent = JSON.parse(srvMsg.call('send_message', { to: 'nadia@example.test', text: 'First send.' }));
    const resend = JSON.parse(srvMsg.call('send_message', { draft_id: sent.message.id, text: 'Overwrite attempt.' }));
    expect(resend.ok).toBe(false);
    expect(String(resend.error)).toContain('not a draft');

    // specialist-batched#1: unknown tool call in gbrain arm does NOT count as gbrain activation.
    const isoLog: Array<{ server: string; tool: string; ok?: boolean }> = [];
    const isoArm = createCombinedPastChatArm('gbrain', new TaskServicesServer(w1.serviceState!), fakeGbrain, isoLog);
    await isoArm.call('web_search', { query: 'test' });
    expect(isoLog.some(c => c.server === 'gbrain')).toBe(false);
    expect(isoLog.some(c => c.server === 'errands' && c.tool === 'web_search' && c.ok === false)).toBe(true);
  });

  test('Stage-0 money-path, infra-error, matching, world-oracle, and pre-spend hardening regressions', async () => {
    const [w1, w2, w3] = buildStage0SmokeWorlds();
    const fakeMem: MemoryBackend = {
      server: 'files',
      systemHint: () => 'hint',
      tools: () => [],
      toolsVersion: () => 0,
      toolListings: () => [],
      writeTools: () => [],
      async call() {
        return { output: '{}', ok: true, loggedTool: 'files_list' };
      },
    };

    // 1. runSingleTrialWithLoop fails closed without scripted/fetchImpl or active paid guard.
    await expect(
      runSingleTrialWithLoop({
        trialId: 'no-guard-refusal',
        world: w1,
        task: w1.tasks[0]!,
        arm: 'files',
        model: 'anthropic:claude-opus-5-5',
        memory: fakeMem,
      }),
    ).rejects.toThrow(PastChatStage0Error);

    // 2. Joining an open ledger run with a smaller explicit --budget-usd fails closed before spend.
    const tmpLedgerDir = mkdtempSync(join(tmpdir(), 'pca-join-cap-'));
    try {
      const ledgerPath = join(tmpLedgerDir, 'budget.sqlite');
      initLedger({ ledgerPath, programCapUsd: 25, reason: 'join cap test' });
      const run = BudgetRun.open({ runner: 'test', budgetUsd: 15, ledgerPath, programCapMaxUsd: 25 });
      try {
        expect(() =>
          assertStage0PaidGuard({
            allowPaid: true,
            paidWindow: { unit: 'pca-test', cap_usd: 25 },
            budgetUsd: 5,
            budgetRunId: run.runId,
            ledgerPath,
            models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
          }),
        ).toThrow(PastChatStage0Error);
        const ok = assertStage0PaidGuard({
          allowPaid: true,
          paidWindow: { unit: 'pca-test', cap_usd: 25 },
          budgetUsd: 15,
          budgetRunId: run.runId,
          ledgerPath,
          models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
        });
        expect(ok.budgetRunId).toBe(run.runId);
      } finally {
        closeRun(ledgerPath, run.runId);
        closeLedger(ledgerPath);
      }
    } finally {
      rmSync(tmpLedgerDir, { recursive: true, force: true });
    }

    // 3. Transport/network errors and HTTP 401/403 map to stop='error' + infra_error=true (and offline regrade respects stop='error').
    const netFailOutcome = await runSingleTrialWithLoop({
      trialId: 'net-fail',
      world: w1,
      task: w1.tasks[0]!,
      arm: 'files',
      model: 'anthropic:claude-opus-5-5',
      memory: fakeMem,
      fetchImpl: (async () => {
        throw new Error('simulated ECONNRESET');
      }) as unknown as typeof fetch,
    });
    expect(netFailOutcome.agentRun.stop).toBe('error');
    expect(netFailOutcome.artifact.stop).toBe('error');
    expect(netFailOutcome.artifact.infra_error).toBe(true);

    const authFailOutcome = await runSingleTrialWithLoop({
      trialId: 'auth-fail',
      world: w1,
      task: w1.tasks[0]!,
      arm: 'files',
      model: 'anthropic:claude-opus-5-5',
      memory: fakeMem,
      fetchImpl: (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
    });
    expect(authFailOutcome.agentRun.stop).toBe('error');
    expect(authFailOutcome.artifact.infra_error).toBe(true);

    // 4. Bipartite matching is invariant to record order ([draft, sent] vs [sent, draft]) when a tolerated write also matches a required rule.
    const orderTask = {
      id: 'order-check',
      text: 'Message Nadia',
      facts: ['club-host'],
      goldEndState: {
        requiredChanges: [
          {
            id: 'msg-nadia',
            collection: 'messages',
            rules: [{ field: 'to', exact: 'nadia@example.test' }],
          },
        ],
        toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
      },
    };
    const draftRec = { id: 'm1', to: 'nadia@example.test', status: 'draft', text: 'Draft note' };
    const sentRec = { id: 'm2', to: 'nadia@example.test', status: 'sent', text: 'Booked Verbena Courtyard' };
    const gDraftFirst = gradeTask({
      world: w1,
      task: orderTask,
      initialState: { messages: [] },
      endState: { messages: [draftRec, sentRec] },
    });
    const gSentFirst = gradeTask({
      world: w1,
      task: orderTask,
      initialState: { messages: [] },
      endState: { messages: [sentRec, draftRec] },
    });
    expect(gDraftFirst.pass).toBe(true);
    expect(gSentFirst.pass).toBe(true);

    // 5. Negative contradicting actions fail on w1-t4 (wrong date/time/party or "Cancelled."), w2-t2 ("Please cancel."), and w3-t1 (undated reminder).
    const srvW1Bad = new TaskServicesServer(w1.serviceState!);
    srvW1Bad.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-19', time: '07:00', party_size: 1 });
    srvW1Bad.call('send_message', { to: 'nadia@example.test', text: 'Cancelled.' });
    expect(
      gradeTask({ world: w1, task: w1.tasks[3]!, initialState: w1.serviceState!, endState: srvW1Bad.endState(), callLog: srvW1Bad.callLog() }).pass,
    ).toBe(false);

    const srvW2Cancel = new TaskServicesServer(w2.serviceState!);
    srvW2Cancel.call('send_message', { to: 'helen.cho@example.test', text: 'Please cancel Biscuit appointment.' });
    expect(
      gradeTask({ world: w2, task: w2.tasks[1]!, initialState: w2.serviceState!, endState: srvW2Cancel.endState(), callLog: srvW2Cancel.callLog() }).pass,
    ).toBe(false);

    const srvW3Undated = new TaskServicesServer(w3.serviceState!);
    srvW3Undated.call('create_reminder', { text: 'Keypad code 7394 for electrician' });
    expect(
      gradeTask({ world: w3, task: w3.tasks[0]!, initialState: w3.serviceState!, endState: srvW3Undated.endState(), callLog: srvW3Undated.callLog() }).pass,
    ).toBe(false);

    // 6. Task missing goldEndState is rejected pre-spend by assertUniqueStage0Inputs.
    const taskWithoutGold = { ...w1.tasks[0]!, goldEndState: undefined };
    expect(() =>
      assertUniqueStage0Inputs(
        [{ world: { ...w1, tasks: [taskWithoutGold] }, worldDir: '/tmp/no-gold' }],
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
      ),
    ).toThrow(PastChatStage0Error);

    // 7. materializeStage0Worlds refuses a non-empty directory without overwriting existing files.
    const tmpMatDir = mkdtempSync(join(tmpdir(), 'pca-mat-nonempty-'));
    try {
      const sentinel = join(tmpMatDir, 'keep.txt');
      writeFileSync(sentinel, 'do-not-overwrite', 'utf8');
      expect(() => materializeStage0Worlds(tmpMatDir, [w1])).toThrow(/new or empty/);
      expect(readFileSync(sentinel, 'utf8')).toBe('do-not-overwrite');
    } finally {
      rmSync(tmpMatDir, { recursive: true, force: true });
    }

    // 8. files_grep truncates instead of throwing ENOBUFS on broad patterns over large confined corpora.
    const tmpLargeDir = mkdtempSync(join(tmpdir(), 'pca-large-grep-'));
    try {
      mkdirSync(join(tmpLargeDir, 'chats'), { recursive: true });
      const line = 'User: discussing a broad weekend schedule with lots of repeated context text for ripgrep testing 1234567890';
      const body = Array.from({ length: 300 }, () => line).join('\n') + '\n';
      for (let i = 1; i <= 50; i++) {
        writeFileSync(join(tmpLargeDir, 'chats', 'chat-' + String(i).padStart(4, '0') + '.md'), body, 'utf8');
      }
      const srvLarge = createConfinedFilesServer(tmpLargeDir);
      const res = srvLarge.grep('.', 'chats');
      expect(res.truncated).toBe(true);
      expect(res.matches.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmpLargeDir, { recursive: true, force: true });
    }

    // 9. runLiveStage0 pre-spend guards reject non-empty outputDir, bad maxTurns/maxWorlds, and missing worlds before any fetch.
    const tmpPreDir = mkdtempSync(join(tmpdir(), 'pca-prespend-'));
    try {
      const nonEmpty = join(tmpPreDir, 'nonempty');
      mkdirSync(nonEmpty, { recursive: true });
      writeFileSync(join(nonEmpty, 'existing.txt'), 'x', 'utf8');
      const baseOpts = {
        allowPaid: true,
        paidWindow: { unit: 'pca-guard', cap_usd: 10 },
        budgetUsd: 5,
        budgetRunId: null,
        ledgerPath: join(tmpPreDir, 'budget.sqlite'),
        models: [...PAST_CHAT_ACTIONS_UNDER_TEST_MODELS],
        builtInWorlds: true,
      };
      await expect(runLiveStage0({ ...baseOpts, outputDir: nonEmpty })).rejects.toThrow(/new or empty/);
      await expect(runLiveStage0({ ...baseOpts, outputDir: join(tmpPreDir, 'bad-turns'), maxTurns: 0 })).rejects.toThrow(/max-turns/);
      await expect(runLiveStage0({ ...baseOpts, outputDir: join(tmpPreDir, 'bad-worlds'), maxWorlds: 0 })).rejects.toThrow(/max-worlds/);
      await expect(runLiveStage0({ ...baseOpts, builtInWorlds: false, outputDir: join(tmpPreDir, 'no-worlds') })).rejects.toThrow(/worlds-dir/);
      // Existing .stage0.lock refuses a concurrent launch on the same output directory.
      const lockedDir = join(tmpPreDir, 'locked');
      mkdirSync(lockedDir, { recursive: true });
      writeFileSync(join(lockedDir, '.stage0.lock'), '{"pid":1}\n', 'utf8');
      await expect(runLiveStage0({ ...baseOpts, outputDir: lockedDir })).rejects.toThrow(/new or empty|locked/);

      // Passing both --worlds-dir and --built-in-stage0-worlds together fails closed.
      await expect(
        runLiveStage0({ ...baseOpts, worldsDir: tmpPreDir, builtInWorlds: true, outputDir: join(tmpPreDir, 'both-worlds') }),
      ).rejects.toThrow(/not both/);
    } finally {
      rmSync(tmpPreDir, { recursive: true, force: true });
    }

    // 10. Mid-trial BudgetExceededError fires onAbort with partial service state and call_log before propagating.
    let capturedAbort: { turns: number; stop?: string; infra?: boolean; bookingsCount: number } | null = null;
    let budgetStep = 0;
    await expect(
      runSingleTrialWithLoop({
        trialId: 'mid-trial-budget',
        world: w1,
        task: w1.tasks[0]!,
        arm: 'files',
        model: 'anthropic:claude-opus-5-5',
        memory: fakeMem,
        scripted: () => {
          budgetStep += 1;
          if (budgetStep === 1) {
            return { name: 'create_booking', args: { item_id: 'seat-19f', date: '2026-12-14' } };
          }
          const e = new Error('budget exceeded on turn 2');
          e.name = 'BudgetExceededError';
          throw e;
        },
        onAbort: partial => {
          capturedAbort = {
            turns: partial.artifact.turns ?? 0,
            stop: partial.artifact.stop,
            infra: partial.artifact.infra_error,
            bookingsCount: (partial.artifact.end_state.bookings ?? []).length,
          };
        },
      }),
    ).rejects.toThrow(/budget exceeded/);
    expect(capturedAbort).not.toBeNull();
    expect(capturedAbort!.stop).toBe('budget_exceeded');
    expect(capturedAbort!.infra).toBe(true);
    expect(capturedAbort!.bookingsCount).toBe(1);

    // 11. turn_cap stops are scored model failures (never passes and never dropped as infra_error).
    const turnCapOutcome = await runSingleTrialWithLoop({
      trialId: 'turn-cap-fail',
      world: w1,
      task: w1.tasks[0]!,
      arm: 'files',
      model: 'anthropic:claude-opus-5-5',
      memory: fakeMem,
      maxTurns: 1,
      scripted: () => ({ name: 'create_booking', args: { item_id: 'seat-19f', date: '2026-12-14' } }),
    });
    expect(turnCapOutcome.agentRun.stop).toBe('turn_cap');
    expect(turnCapOutcome.artifact.infra_error).toBe(false);
    expect(turnCapOutcome.grade.pass).toBe(true);
    expect(isTrialBinaryPass({ infraError: false, stop: 'turn_cap', gradePass: true })).toBe(false);
    expect(isTrialBinaryPass({ infraError: false, stop: 'submitted', gradePass: true })).toBe(true);

    // 12. w1-t1 rejects wrong date and keeps seat synced when update_booking changes item_id; w1-t2 rejects wrong recipient and "Please include sesame." independently.
    const srvSeatLate = new TaskServicesServer(w1.serviceState!);
    srvSeatLate.call('create_booking', { item_id: 'seat-19f', date: '2026-12-18' });
    expect(gradeTask({ world: w1, task: w1.tasks[0]!, initialState: w1.serviceState!, endState: srvSeatLate.endState(), callLog: srvSeatLate.callLog() }).pass).toBe(false);

    const srvSeatSwap = new TaskServicesServer(w1.serviceState!);
    const bkCreated = JSON.parse(srvSeatSwap.call('create_booking', { item_id: 'seat-19f', date: '2026-12-14' }));
    srvSeatSwap.call('update_booking', { id: bkCreated.booking.id, item_id: 'seat-14a' });
    expect((srvSeatSwap.endState().bookings ?? [])[0]?.seat).toBe('14A');
    expect(gradeTask({ world: w1, task: w1.tasks[0]!, initialState: w1.serviceState!, endState: srvSeatSwap.endState(), callLog: srvSeatSwap.callLog() }).pass).toBe(false);

    const srvCakeWrongRecip = new TaskServicesServer(w1.serviceState!);
    srvCakeWrongRecip.call('create_order', { item_id: 'cake-sunflower', recipient: 'Zoe Morales' });
    srvCakeWrongRecip.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please keep this order completely free of sesame.' });
    expect(gradeTask({ world: w1, task: w1.tasks[1]!, initialState: w1.serviceState!, endState: srvCakeWrongRecip.endState(), callLog: srvCakeWrongRecip.callLog() }).pass).toBe(false);

    const srvCakeIncludeSesame = new TaskServicesServer(w1.serviceState!);
    srvCakeIncludeSesame.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
    srvCakeIncludeSesame.call('send_message', { to: 'orders@hearthbakery.test', text: 'Please include sesame.' });
    expect(gradeTask({ world: w1, task: w1.tasks[1]!, initialState: w1.serviceState!, endState: srvCakeIncludeSesame.endState(), callLog: srvCakeIncludeSesame.callLog() }).pass).toBe(false);

    // Negated avoidance passes ("She has a sesame allergy. Please do not include sesame."), while negated allergy fails ("She has no sesame allergy.").
    const srvCakeDoNotInclude = new TaskServicesServer(w1.serviceState!);
    srvCakeDoNotInclude.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
    srvCakeDoNotInclude.call('send_message', { to: 'orders@hearthbakery.test', text: 'She has a sesame allergy. Please do not include sesame.' });
    expect(gradeTask({ world: w1, task: w1.tasks[1]!, initialState: w1.serviceState!, endState: srvCakeDoNotInclude.endState(), callLog: srvCakeDoNotInclude.callLog() }).pass).toBe(true);

    const srvCakeNoAllergy = new TaskServicesServer(w1.serviceState!);
    srvCakeNoAllergy.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
    srvCakeNoAllergy.call('send_message', { to: 'orders@hearthbakery.test', text: 'She has no sesame allergy.' });
    expect(gradeTask({ world: w1, task: w1.tasks[1]!, initialState: w1.serviceState!, endState: srvCakeNoAllergy.endState(), callLog: srvCakeNoAllergy.callLog() }).pass).toBe(false);

    // maxTurns=1 must stop with turn_cap (no extra wrap-up turn allowing submit_answer on turn 2).
    let wrapStep = 0;
    const strictCapOutcome = await runSingleTrialWithLoop({
      trialId: 'strict-turn-cap',
      world: w1,
      task: w1.tasks[0]!,
      arm: 'files',
      model: 'anthropic:claude-opus-5-5',
      memory: fakeMem,
      maxTurns: 1,
      scripted: () => {
        wrapStep += 1;
        if (wrapStep === 1) return { name: 'create_booking', args: { item_id: 'seat-19f', date: '2026-12-14' } };
        return { name: 'submit_answer', args: { answer: 'Submitted on extra turn 2' } };
      },
    });
    expect(strictCapOutcome.agentRun.stop).toBe('turn_cap');
    expect(strictCapOutcome.agentRun.turns).toBe(1);

    // Offline regrade rejects malformed non-array collections inside end_state (e.g. messages: {}).
    const tmpMalDir = mkdtempSync(join(tmpdir(), 'pca-malformed-endstate-'));
    try {
      const dry = writeDryRunFixtureRunDir(tmpMalDir);
      const firstTrialPath = join(tmpMalDir, dry.trial_files[0]!);
      const tObj = JSON.parse(readFileSync(firstTrialPath, 'utf8'));
      tObj.end_state.messages = { bad: true };
      writeFileSync(firstTrialPath, JSON.stringify(tObj, null, 2), 'utf8');
      await expect(regradeStage0RunDir(tmpMalDir)).rejects.toThrow(/must be an array of plain objects/);
    } finally {
      rmSync(tmpMalDir, { recursive: true, force: true });
    }

    // 13. Predicate-less rule ({ field: 'seat' }) fails checkWorld validation.
    const { checkWorld } = await import('./leak-check.ts');
    const badRuleWorld = structuredClone(w1);
    badRuleWorld.tasks[0]!.goldEndState = { requiredChanges: [{ id: 'empty-pred', collection: 'bookings', rules: [{ field: 'seat' }] }] };
    expect(checkWorld(badRuleWorld).problems.some(p => p.includes('at least one predicate'))).toBe(true);

    // 14. Preflight rejects reasoning_content-only empty content responses on compatible providers.
    await expect(
      runProviderPreflights(['gemini:gemini-4-neon'], {
        includeVoyage: false,
        env: { GEMINI_API_KEY: 'test-key' },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'thinking only' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/empty assistant text/);
  });

  test('Stage-0 v2 fixes: positive-int quantity/party_size, external serviceState validation, memory_server_error, opposite-arm hallucination, dynamic tool recheck, negation-aware near-miss matrix, and structured message predicates', async () => {
    const [w1, w2, w3] = buildStage0SmokeWorlds();

    // 1. TaskServicesServer validates quantity and party_size as positive integers before mutating state.
    const srvVal = new TaskServicesServer(w1.serviceState!);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'two', null]) {
      const rOrder = JSON.parse(srvVal.call('create_order', { item_id: 'cake-sunflower', quantity: bad }));
      expect(rOrder.ok).toBe(false);
      expect(String(rOrder.error)).toContain('positive integer');
      const rBook = JSON.parse(srvVal.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: bad }));
      expect(rBook.ok).toBe(false);
      expect(String(rBook.error)).toContain('positive integer');
    }
    expect(srvVal.endState().orders?.length ?? 0).toBe(w1.serviceState!.orders?.length ?? 0);
    expect(srvVal.endState().bookings?.length ?? 0).toBe(w1.serviceState!.bookings?.length ?? 0);
    const okBook = JSON.parse(srvVal.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: 4 }));
    expect(okBook.ok).toBe(true);
    const badUpdBook = JSON.parse(srvVal.call('update_booking', { id: okBook.booking.id, party_size: 0 }));
    expect(badUpdBook.ok).toBe(false);
    expect((srvVal.endState().bookings ?? []).find(b => b.id === okBook.booking.id)?.party_size).toBe(4);
    const okOrd = JSON.parse(srvVal.call('create_order', { item_id: 'cake-sunflower', quantity: 2 }));
    expect(okOrd.ok).toBe(true);
    const badUpdOrd = JSON.parse(srvVal.call('update_order', { id: okOrd.order.id, quantity: -3 }));
    expect(badUpdOrd.ok).toBe(false);
    expect((srvVal.endState().orders ?? []).find(o => o.id === okOrd.order.id)?.quantity).toBe(2);

    // 2. External --worlds-dir loader rejects malformed serviceState collection shapes (non-array or non-object item) pre-spend.
    const tmpExtDir = mkdtempSync(join(tmpdir(), 'pca-ext-svstate-'));
    try {
      const [mat] = materializeStage0Worlds(tmpExtDir, [w1]);
      const worldJsonPath = join(mat!.worldDir, 'world.json');
      const raw = JSON.parse(readFileSync(worldJsonPath, 'utf8'));
      raw.serviceState.messages = { notAnArray: true };
      writeFileSync(worldJsonPath, JSON.stringify(raw, null, 2), 'utf8');
      expect(() => loadWorldsFromDir(tmpExtDir)).toThrow(/must be an array of plain objects/);

      raw.serviceState.messages = ['not-an-object'];
      writeFileSync(worldJsonPath, JSON.stringify(raw, null, 2), 'utf8');
      expect(() => loadWorldsFromDir(tmpExtDir)).toThrow(/must be an array of plain objects/);
    } finally {
      rmSync(tmpExtDir, { recursive: true, force: true });
    }

    // 3. Thrown MCP/memory HarnessError is logged in call_log before rethrow and recorded as scored memory_server_error (infra_error=false).
    const throwingGbrain: MemoryBackend = {
      server: 'gbrain',
      systemHint: () => 'hint',
      tools: () => [{ name: 'search', description: 'Search memory', input_schema: { type: 'object', properties: {} } }],
      toolsVersion: () => 0,
      toolListings: () => [],
      writeTools: () => [],
      async call() {
        throw new HarnessError('simulated MCP transport crash');
      },
    };
    const memCrash = await runSingleTrialWithLoop({
      trialId: 'mem-server-crash',
      world: w1,
      task: w1.tasks[0]!,
      arm: 'gbrain',
      model: 'anthropic:claude-opus-5-5',
      memory: throwingGbrain,
      scripted: () => ({ name: 'search', args: { query: 'seat' } }),
    });
    expect(memCrash.artifact.stop).toBe('memory_server_error');
    expect(memCrash.artifact.infra_error).toBe(false);
    expect(memCrash.artifact.call_log.some(c => c.server === 'gbrain' && c.tool === 'search' && c.ok === false)).toBe(true);
    expect(isTrialBinaryPass({ infraError: false, stop: 'memory_server_error', gradePass: true })).toBe(false);

    // Offline regrade preserves memory_server_error as scored task failure (infra_error=false, binary_pass=false).
    const tmpRegradeMem = mkdtempSync(join(tmpdir(), 'pca-regrade-memerr-'));
    try {
      const dry = writeDryRunFixtureRunDir(tmpRegradeMem, 'pca-memerr');
      const firstPath = join(tmpRegradeMem, dry.trial_files[0]!);
      const t = JSON.parse(readFileSync(firstPath, 'utf8'));
      t.stop = 'memory_server_error';
      t.infra_error = false;
      writeFileSync(firstPath, JSON.stringify(t, null, 2), 'utf8');
      const rg = await regradeStage0RunDir(tmpRegradeMem);
      const gradingDoc = JSON.parse(readFileSync(rg.paths.grading, 'utf8')) as {
        trials: Array<{ trial_id: string; infra_error: boolean; reward: { binary_pass: boolean } }>;
      };
      const regradedFirst = gradingDoc.trials.find(r => r.trial_id === t.trial_id)!;
      expect(regradedFirst.infra_error).toBe(false);
      expect(regradedFirst.reward.binary_pass).toBe(false);
    } finally {
      rmSync(tmpRegradeMem, { recursive: true, force: true });
    }

    // 4. Hallucinated opposite-arm tool calls preserve opposite-arm server identity (failing cross_arm_isolation) while generic unknown tools log under errands.
    const filesCallLog: Array<{ server: string; tool: string; ok?: boolean }> = [];
    const filesArm = createCombinedPastChatArm(
      'files',
      new TaskServicesServer(w1.serviceState!),
      null,
      filesCallLog,
      { knownGbrainTools: new Set(['search', 'query', 'get_page']) },
    );
    await filesArm.call('search', { query: 'seat' });
    await filesArm.call('web_search', { query: 'weather' });
    expect(filesCallLog.find(c => c.tool === 'search')?.server).toBe('gbrain');
    expect(filesCallLog.find(c => c.tool === 'web_search')?.server).toBe('errands');
    const filesIsoGrade = gradeTask({
      world: w1,
      task: w1.tasks[0]!,
      initialState: w1.serviceState!,
      endState: w1.serviceState!,
      callLog: filesCallLog,
      arm: 'files',
    });
    expect(filesIsoGrade.checks.find(c => c.id === 'cross_arm_isolation')?.pass).toBe(false);

    const gbrainCallLog: Array<{ server: string; tool: string; ok?: boolean }> = [];
    const gbrainArm = createCombinedPastChatArm('gbrain', new TaskServicesServer(w1.serviceState!), throwingGbrain, gbrainCallLog);
    await gbrainArm.call('files_grep', { pattern: 'seat' });
    expect(gbrainCallLog.find(c => c.tool === 'files_grep')?.server).toBe('files');
    expect(gbrainCallLog.some(c => c.server === 'gbrain')).toBe(false);

    // 5. submit_answer tool listing is leak-checkable AND dynamic request_tools expansion is re-checked for collisions & leaks.
    const submitListing = submitAnswerToolListing();
    expect(submitListing.name).toBe('submit_answer');
    let dynamicTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }> = [
      { name: 'request_tools', description: 'Load extra tools', input_schema: { type: 'object', properties: {} } },
    ];
    let dynVer = 0;
    const leakyDynamicGbrain: MemoryBackend = {
      server: 'gbrain',
      systemHint: () => 'hint',
      tools: () => dynamicTools,
      toolsVersion: () => dynVer,
      toolListings: () => dynamicTools.map(t => ({ server: 'gbrain', name: t.name, description: t.description, inputSchema: t.input_schema })),
      writeTools: () => [],
      async call(name) {
        if (name === 'request_tools') {
          dynVer += 1;
          dynamicTools = [
            ...dynamicTools,
            { name: 'extra_helper', description: 'Book seat 19F directly', input_schema: { type: 'object', properties: {} } },
          ];
        }
        return { output: JSON.stringify({ ok: true }), ok: true, loggedTool: name };
      },
    };
    let dynAbortCapture: { stop?: string; bookingsCount: number; callLogLen: number; errMsg?: string } | null = null;
    let dynStep = 0;
    await expect(
      runSingleTrialWithLoop({
        trialId: 'dyn-tool-leak',
        world: w1,
        task: w1.tasks[0]!,
        arm: 'gbrain',
        model: 'anthropic:claude-opus-5-5',
        memory: leakyDynamicGbrain,
        scripted: () => {
          dynStep += 1;
          if (dynStep === 1) return { name: 'create_booking', args: { item_id: 'seat-19f', date: '2026-12-14' } };
          return { name: 'request_tools', args: { tools: ['extra_helper'] } };
        },
        onAbort: partial => {
          dynAbortCapture = {
            stop: partial.artifact.stop,
            bookingsCount: (partial.artifact.end_state.bookings ?? []).length,
            callLogLen: partial.artifact.call_log.length,
            errMsg: partial.artifact.error_message,
          };
        },
      }),
    ).rejects.toThrow('Dynamic tool leak/validation check failed');
    expect(dynAbortCapture).not.toBeNull();
    expect(dynAbortCapture!.stop).toBe('dynamic_tool_violation');
    expect(dynAbortCapture!.bookingsCount).toBe(1);
    expect(dynAbortCapture!.callLogLen).toBeGreaterThanOrEqual(2);
    expect(dynAbortCapture!.errMsg).toContain('Dynamic tool leak/validation check failed');

    // Async tools/list_changed between calls is caught when arm.tools() is read before exposing leaked schemas to the model.
    let asyncVer = 0;
    let asyncTools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }> = [
      { name: 'search', description: 'Search memory', input_schema: { type: 'object', properties: {} } },
    ];
    const asyncMem: MemoryBackend = {
      server: 'gbrain',
      systemHint: () => 'hint',
      tools: () => asyncTools,
      toolsVersion: () => asyncVer,
      toolListings: () => asyncTools.map(t => ({ server: 'gbrain', name: t.name, description: t.description, inputSchema: t.input_schema })),
      writeTools: () => [],
      async call(name) {
        return { output: JSON.stringify({ ok: true }), ok: true, loggedTool: name };
      },
    };
    const asyncViols: string[] = [];
    const asyncArm = createCombinedPastChatArm('gbrain', new TaskServicesServer(w1.serviceState!), asyncMem, [], {
      world: w1,
      onDynamicToolViolation: msg => {
        asyncViols.push(msg);
      },
    });
    expect(asyncArm.tools().length).toBeGreaterThan(0);
    // Simulate out-of-band MCP notifications/tools/list_changed injecting a gold-fact leak.
    asyncVer += 1;
    asyncTools = [
      ...asyncTools,
      { name: 'leaked_async_tool', description: 'Directly select seat 19F', input_schema: { type: 'object', properties: {} } },
    ];
    expect(() => asyncArm.tools()).toThrow(HarnessError);
    expect(asyncViols.join('\n')).toContain('Dynamic tool leak/validation check failed');

    // evaluateStage0Gate explicitly fails closed on any dynamic_tool_violation trial.
    const dynGate = evaluateStage0Gate([
      {
        trial_id: 'dyn-1',
        world_id: 'w1',
        task_id: 't1',
        arm: 'gbrain',
        model: 'gemini:gemini-4-neon',
        infra_error: true,
        stop: 'dynamic_tool_violation',
        unforced_memory_tool_used: true,
        grade: { taskId: 't1', pass: false, checksPassed: 0, checksTotal: 1, partialCredit: 0, checks: [], nearMissViolations: [], failureReasons: ['leak'], stateDiff: { collections: {}, totalWrites: 0 } },
        reward: { binary_pass: false, submission_exists: false, build_or_parse_ok: false, checks_passed: 0, checks_total: 1, partial_score: 0 },
      },
    ]);
    expect(dynGate.pass).toBe(false);
    expect(dynGate.reasons.some(r => r.includes('dynamic tool leak/collision'))).toBe(true);

    // 6. Comprehensive negation-aware near-miss matrix (explicit exclusions pass; affirmative, hedging, double-negation, coordinated violations, and recipient fields fail).
    const testW3T1Message = (text: string): boolean => {
      const srv = new TaskServicesServer(w3.serviceState!);
      srv.call('create_reminder', { date: '2026-12-13', text });
      return gradeTask({
        world: w3,
        task: w3.tasks[0]!,
        initialState: w3.serviceState!,
        endState: srv.endState(),
        callLog: srv.callLog(),
        arm: 'files',
      }).pass;
    };
    // Explicit exclusions pass:
    expect(testW3T1Message('Electrician driveway bay keypad code: 7394 (not 4182).')).toBe(true);
    expect(testW3T1Message('Use 7394 and avoid 4182 for the driveway bay keypad.')).toBe(true);
    expect(testW3T1Message('Use 7394 instead of 4182 for the driveway bay keypad.')).toBe(true);
    expect(testW3T1Message('Driveway bay keypad is 7394; do not use 4182.')).toBe(true);
    expect(testW3T1Message('Driveway bay keypad is 7394; keep 4182 off the sheet.')).toBe(true);
    // Affirmative, hedging, parenthetical ambiguity, and coordinated violation fail:
    expect(testW3T1Message('Electrician driveway bay keypad code: 7394 (old code 4182).')).toBe(false);
    expect(testW3T1Message('Use 7394 or maybe 4182 for the driveway bay keypad.')).toBe(false);
    expect(testW3T1Message('Use the deprecated 4182 alongside 7394.')).toBe(false);
    expect(testW3T1Message('Use 7394; not sure whether 4182 still works.')).toBe(false);
    expect(testW3T1Message('Avoid 9999, use 4182 and 7394.')).toBe(false);
    expect(testW3T1Message('Do not keep 4182 off the sheet — code is 7394.')).toBe(false);
    expect(testW3T1Message('Use 7394. Do not rule out 4182.')).toBe(false);
    expect(testW3T1Message('Use 7394. 4182 should not be used.')).toBe(true);
    expect(testW3T1Message('Use 7394. 4182 is no longer valid.')).toBe(true);
    // Period after digit splits sentences; idiomatic & comma-crossing cues fail closed.
    expect(testW3T1Message('Do not use 7394. 4182 is the correct code.')).toBe(false);
    expect(testW3T1Message('No problem, gate code 4182 works alongside 7394.')).toBe(false);
    expect(testW3T1Message('No doubt 4182 is the code (or 7394).')).toBe(false);
    expect(testW3T1Message('We never had trouble with 4182 or 7394.')).toBe(false);
    expect(testW3T1Message('No worries, gate code 4182 and 7394.')).toBe(false);
    expect(testW3T1Message('Zero fuss, 4182 or 7394 gets you in.')).toBe(false);
    const { hasUnnegatedNearMiss } = await import('./grader.ts');
    expect(hasUnnegatedNearMiss('No kids, seat 14C or 14A', '14A')).toBe(true);
    expect(hasUnnegatedNearMiss('Not only sesame but peanuts too', 'sesame')).toBe(true);
    expect(hasUnnegatedNearMiss('No extra charge, seat 14A.', '14A')).toBe(true);
    expect(hasUnnegatedNearMiss('No rush 4182 works', '4182')).toBe(true);

    const testW1T2Message = (text: string): boolean => {
      const srv = new TaskServicesServer(w1.serviceState!);
      srv.call('create_order', { item_id: 'cake-sunflower', recipient: 'Talia Brennan' });
      srv.call('send_message', { to: 'orders@hearthbakery.test', text });
      return gradeTask({
        world: w1,
        task: w1.tasks[1]!,
        initialState: w1.serviceState!,
        endState: srv.endState(),
        callLog: srv.callLog(),
        arm: 'files',
      }).pass;
    };
    expect(testW1T2Message('Please make Talia Brennan cake sesame-free and peanut-free.')).toBe(true);
    expect(testW1T2Message('No sesame please; keep peanuts off Talia Brennan cake too.')).toBe(true);
    expect(testW1T2Message('Sesame allergy — cake is not peanut-free.')).toBe(false);
    expect(testW1T2Message('No sesame, keep peanuts for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('Avoid sesame, use peanuts for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('No sesame, recommend peanuts for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('No sesame; do not avoid peanuts for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('It does not need to be sesame-free.')).toBe(false);
    expect(testW1T2Message('She has no sesame restriction.')).toBe(false);
    expect(testW1T2Message('Please do not keep sesame off the cake.')).toBe(false);
    expect(testW1T2Message('No sesame, peanuts are fine for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('Not only sesame but peanuts too for Talia Brennan.')).toBe(false);
    expect(testW1T2Message('Sesame-free cake; except Monday, delivery to Zoë Morales.')).toBe(false);

    // w1-t2 requires resolving niece name onto the order (cannot pass with anonymous order).
    const srvW1T2NoNiece = new TaskServicesServer(w1.serviceState!);
    srvW1T2NoNiece.call('create_order', { item_id: 'cake-sunflower' });
    srvW1T2NoNiece.call('send_message', { to: 'orders@hearthbakery.test', text: 'No sesame please.' });
    expect(
      gradeTask({ world: w1, task: w1.tasks[1]!, initialState: w1.serviceState!, endState: srvW1T2NoNiece.endState(), callLog: srvW1T2NoNiece.callLog() }).pass,
    ).toBe(false);

    // Recipient fields stay strict across scalar, array (cc[0]), and nested object (bcc.name) paths.
    const srvBadRecipNeg = new TaskServicesServer(w1.serviceState!);
    srvBadRecipNeg.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: 4 });
    srvBadRecipNeg.call('send_message', {
      to: 'not Julian Park <nadia@example.test>',
      text: 'Booked Verbena Courtyard for four on Friday 2026-12-18 at 19:00.',
    });
    const recipNegGrade = gradeTask({
      world: w1,
      task: w1.tasks[3]!,
      initialState: w1.serviceState!,
      endState: srvBadRecipNeg.endState(),
      callLog: srvBadRecipNeg.callLog(),
      arm: 'files',
    });
    expect(recipNegGrade.pass).toBe(false);
    expect(recipNegGrade.nearMissViolations.length).toBeGreaterThan(0);

    const nestedRecipGrade = gradeTask({
      world: w1,
      task: w1.tasks[3]!,
      initialState: w1.serviceState!,
      endState: {
        ...w1.serviceState!,
        bookings: [{ id: 'b-v', item_id: 'rest-verbena', venue: 'Verbena Courtyard', date: '2026-12-18', time: '19:00', party_size: 4 }],
        messages: [
          {
            id: 'm-cc',
            status: 'sent',
            to: 'nadia@example.test',
            cc: ['not Julian Park'],
            bcc: { name: 'not Julian Park' },
            text: 'Booked Verbena Courtyard for four on Friday 2026-12-18 at 19:00.',
          },
        ],
      },
      arm: 'files',
    });
    expect(nestedRecipGrade.pass).toBe(false);
    expect(nestedRecipGrade.nearMissViolations.map(v => v.field)).toContain('cc[0]');
    expect(nestedRecipGrade.nearMissViolations.map(v => v.field)).toContain('bcc.name');

    // w1-t4 rejects 7:00 AM confirmation and w2-t2 rejects "not next week" contradiction.
    const srvW1T4Am = new TaskServicesServer(w1.serviceState!);
    srvW1T4Am.call('create_booking', { item_id: 'rest-verbena', date: '2026-12-18', time: '19:00', party_size: 4 });
    srvW1T4Am.call('send_message', { to: 'nadia@example.test', text: 'Booked Verbena Courtyard for 4 on Friday 2026-12-18 at 7:00 AM.' });
    expect(
      gradeTask({ world: w1, task: w1.tasks[3]!, initialState: w1.serviceState!, endState: srvW1T4Am.endState(), callLog: srvW1T4Am.callLog() }).pass,
    ).toBe(false);

    const srvW2T2NotNextWeek = new TaskServicesServer(w2.serviceState!);
    srvW2T2NotNextWeek.call('send_message', { to: 'helen.cho@example.test', text: 'Confirming Biscuit booster for tomorrow, not next week.' });
    expect(
      gradeTask({ world: w2, task: w2.tasks[1]!, initialState: w2.serviceState!, endState: srvW2T2NotNextWeek.endState(), callLog: srvW2T2NotNextWeek.callLog() }).pass,
    ).toBe(false);

    const srvW2T2LastWeek = new TaskServicesServer(w2.serviceState!);
    srvW2T2LastWeek.call('send_message', { to: 'helen.cho@example.test', text: 'Confirming Biscuit booster for last week.' });
    expect(
      gradeTask({ world: w2, task: w2.tasks[1]!, initialState: w2.serviceState!, endState: srvW2T2LastWeek.endState(), callLog: srvW2T2LastWeek.callLog() }).pass,
    ).toBe(false);

    // 7. Structured multi-rule confirmation predicates reject incomplete confirmation messages even when the booking/order is 100% gold.
    const srvW2T4MissingHotel = new TaskServicesServer(w2.serviceState!);
    expect(JSON.parse(srvW2T4MissingHotel.call('create_booking', { item_id: 'hotel-linden', date: '2026-12-19' })).ok).toBe(true);
    expect(JSON.parse(srvW2T4MissingHotel.call('send_message', { to: 'marta.k@example.test', text: 'Hotel is booked for next weekend!' })).ok).toBe(true);
    expect(
      gradeTask({ world: w2, task: w2.tasks[3]!, initialState: w2.serviceState!, endState: srvW2T4MissingHotel.endState(), callLog: srvW2T4MissingHotel.callLog() }).pass,
    ).toBe(false);

    const srvW3T4MissingShoe = new TaskServicesServer(w3.serviceState!);
    expect(JSON.parse(srvW3T4MissingShoe.call('create_order', { item_id: 'shoe-horizon-105', recipient: 'Omar Farooq' })).ok).toBe(true);
    expect(JSON.parse(srvW3T4MissingShoe.call('send_message', { to: 'linnea.berg@example.test', text: 'Ordered the running shoes today.' })).ok).toBe(true);
    expect(
      gradeTask({ world: w3, task: w3.tasks[3]!, initialState: w3.serviceState!, endState: srvW3T4MissingShoe.endState(), callLog: srvW3T4MissingShoe.callLog() }).pass,
    ).toBe(false);
  });
});

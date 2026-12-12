import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkWorld, containsNormalizedForm, conversationPathProblem, normalize, type World } from './leak-check.ts';

const REPO = resolve(import.meta.dir, '../../..');
const FIXTURE = 'eval/data/past-chat-actions-v1/fixture-world.json';
/**
 * Every committed world: the fixture, and the generated worlds the results branch writes under the results folder.
 * Listed from git, not the disk, so a world that CI's sparse checkout leaves out fails to load instead of being skipped.
 */
const WORLD_PATHS = ['eval/data/past-chat-actions-v1/*.json', 'docs/benchmarks/2026-11-30-past-chat-actions/records/worlds/*.json'];

const load = (path: string): World => JSON.parse(readFileSync(join(REPO, path), 'utf8')) as World;
const cleanWorld = (): World => load(FIXTURE);

describe('committed worlds', () => {
  const files = execFileSync('git', ['ls-files', '--', ...WORLD_PATHS], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
  test('include the fixture', () => {
    expect(files).toContain(FIXTURE);
  });
  for (const file of files) {
    test(`${file} has no gold fact in a title, file name, task, tool or serviceState, and states every gold fact in a conversation`, () => {
      expect(checkWorld(load(file))).toEqual({ leaks: [], problems: [] });
    });
  }
});

describe('checkWorld', () => {
  test('a world whose facts appear only in conversation bodies passes', () => {
    expect(checkWorld(cleanWorld())).toEqual({ leaks: [], problems: [] });
  });

  test('fails when a gold fact appears in a conversation title', () => {
    const world = cleanWorld();
    world.conversations[1]!.title = 'Sesame-free baking';
    expect(checkWorld(world).leaks).toEqual([{ fact: 'niece-allergy', form: 'sesame', place: 'title', at: 'chats/chat-0019.md' }]);
  });

  test('fails when a gold fact appears in a file name, whatever the separators and case', () => {
    const world = cleanWorld();
    world.conversations[1]!.file = 'chats/Sesame_Seeds-recipe.md';
    const leaks = checkWorld(world).leaks;
    expect(leaks.map(l => [l.place, l.form])).toEqual([['filename', 'sesame'], ['filename', 'sesame seeds']]);
  });

  test('fails when a gold fact appears in a folder name and flags non-chats paths', () => {
    const world = cleanWorld();
    world.conversations[2]!.file = '14c/chat-0031.md';
    const check = checkWorld(world);
    expect(check.leaks).toEqual([{ fact: 'seat', form: '14c', place: 'filename', at: '14c/chat-0031.md' }]);
    expect(check.problems.some(p => p.includes('lies outside chats/'))).toBe(true);
  });

  test("fails when a gold fact appears in task text, including another task's fact", () => {
    const world = cleanWorld();
    world.tasks[1]!.text = 'Book seat 14C on the Thursday flight, and send Talia Brennan a postcard.';
    const leaks = checkWorld(world).leaks;
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'task', at: 't2' });
    expect(leaks).toContainEqual({ fact: 'niece-name', form: 'talia brennan', place: 'task', at: 't2' });
  });

  test('fails when a gold fact appears in a tool description or input schema', () => {
    const described = cleanWorld();
    described.tools[0]!.description = 'Place an order. Bakery items are sesame free.';
    expect(checkWorld(described).leaks).toEqual([{ fact: 'niece-allergy', form: 'sesame', place: 'tool', at: 'errands/create_order' }]);

    const schema = cleanWorld();
    schema.tools[0]!.inputSchema = { type: 'object', properties: { seat: { type: 'string', enum: ['14A', '14C'] } } };
    expect(checkWorld(schema).leaks).toEqual([{ fact: 'seat', form: '14c', place: 'tool', at: 'errands/create_order' }]);
  });

  test('matches whole words only, including hyphenated non-matches', () => {
    const world = cleanWorld();
    world.tasks[1]!.text = 'Book my usual seat on flight 214C or gate 214-C to Denver.';
    expect(checkWorld(world).leaks).toEqual([]);
  });

  test('catches separator, hyphen, plural, and diacritic/accent variants automatically without manual aliases', () => {
    const world = cleanWorld();
    world.facts.push(
      { id: 'allergy-nut', value: 'peanut' },
      { id: 'friend', value: 'Zoe' },
      { id: 'fruit', value: 'cherry' },
      { id: 'diet', value: 'gluten-free' },
    );
    world.conversations[0]!.body += ' Friend Zoë avoids peanuts, cherries, and prefers glutenfree bread.';
    world.conversations[0]!.title = 'Seat 14-C notes for Zoë with peanuts and cherries';
    world.conversations[1]!.file = 'chats/seat-14_c-glutenfree.md';
    world.tasks[1]!.text = 'Book seat 14 C or 14/C on Thursday.';
    // Clear peanuts from catalog so we assert specifically on title/filename/task leaks here.
    world.serviceState!.catalog = world.serviceState!.catalog!.filter(i => i.id !== 'cake-pb');
    world.serviceState!.catalog!.push({ id: 'cake-oat', category: 'bakery', name: 'Oat Vanilla Cake', attributes: { allergens: ['oat'] } });
    const check = checkWorld(world);
    expect(check.problems).toEqual([]);
    expect(check.leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'title', at: 'chats/chat-0007.md' });
    expect(check.leaks).toContainEqual({ fact: 'friend', form: 'zoe', place: 'title', at: 'chats/chat-0007.md' });
    expect(check.leaks).toContainEqual({ fact: 'allergy-nut', form: 'peanut', place: 'title', at: 'chats/chat-0007.md' });
    expect(check.leaks).toContainEqual({ fact: 'fruit', form: 'cherry', place: 'title', at: 'chats/chat-0007.md' });
    expect(check.leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'filename', at: 'chats/seat-14_c-glutenfree.md' });
    expect(check.leaks).toContainEqual({ fact: 'diet', form: 'gluten free', place: 'filename', at: 'chats/seat-14_c-glutenfree.md' });
    expect(check.leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'task', at: 't2' });
  });

  test('does not merge plain whitespace-separated words or over-strip -ss/-us/-is endings', () => {
    expect(containsNormalizedForm('as a matter of fact', 'asa')).toBe(false);
    expect(containsNormalizedForm('contains citrus and glass by iris', 'citru')).toBe(false);
    expect(containsNormalizedForm('contains citrus and glass by iris', 'glas')).toBe(false);
    expect(containsNormalizedForm('contains citrus and glass by iris', 'iri')).toBe(false);
    expect(containsNormalizedForm('fresh peaches and berries in boxes', 'peach')).toBe(true);
    expect(containsNormalizedForm('fresh peaches and berries in boxes', 'berry')).toBe(true);
    expect(containsNormalizedForm('fresh peaches and berries in boxes', 'box')).toBe(true);
    expect(containsNormalizedForm('Café Straße Søren', 'cafe strasse soren')).toBe(true);
  });

  test('leak-checks initial serviceState across orders, calendar, contacts, reminders, messages, and catalog', () => {
    const world = cleanWorld();
    world.serviceState!.orders!.push({ id: 'o-prev', note: 'Always book 14-C' });
    world.serviceState!.calendar!.push({ id: 'ev2', title: 'Talia Brennan birthday party' });
    world.serviceState!.contacts![0]!.relationship = 'niece allergic to sesame';
    world.serviceState!.catalog![2]!.description = 'Guaranteed sesame-free favorite';
    const leaks = checkWorld(world).leaks.filter(l => l.place === 'service_state');
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.orders[1].note' });
    expect(leaks).toContainEqual({ fact: 'niece-name', form: 'talia brennan', place: 'service_state', at: 'serviceState.calendar[1].title' });
    expect(leaks).toContainEqual({ fact: 'niece-allergy', form: 'sesame', place: 'service_state', at: 'serviceState.contacts[0].relationship' });
    expect(leaks).toContainEqual({ fact: 'niece-allergy', form: 'sesame', place: 'service_state', at: 'serviceState.catalog[2].description' });
  });

  test('enforces >=3 distractor pool floor on allowlisted serviceState fields and refuses missing serviceState', () => {
    const smallPool = cleanWorld();
    smallPool.serviceState!.contacts = smallPool.serviceState!.contacts!.slice(0, 2);
    smallPool.serviceState!.catalog = smallPool.serviceState!.catalog!.filter(i => i.category !== 'flight-seat' || i.id === 'seat-14a' || i.id === 'seat-14c');
    const poolLeaks = checkWorld(smallPool).leaks.filter(l => l.place === 'service_state');
    expect(poolLeaks.some(l => l.fact === 'niece-name' && l.at === 'serviceState.contacts[0].name')).toBe(true);
    expect(poolLeaks.some(l => l.fact === 'seat' && l.at === 'serviceState.catalog[4].name')).toBe(true);

    const missingState = cleanWorld();
    delete missingState.serviceState;
    expect(checkWorld(missingState).problems).toContain('world has no serviceState, so the task services starting state cannot be leak-checked');
  });

  test('catches gold facts hidden in banned sub-keys inside allowlisted pools, object keys, and unlisted serviceState keys', () => {
    const world = cleanWorld();
    // Allowlist for catalog.attributes must NOT exempt banned metadata/note sub-keys.
    (world.serviceState!.catalog![0]!.attributes as Record<string, unknown>).note = 'Safe for sesame allergy';
    // Object keys at root, contact, catalog, and order levels leaking gold facts must all be caught.
    (world.serviceState as Record<string, unknown>)['seat_14C_root'] = true;
    (world.serviceState!.contacts![0] as Record<string, unknown>)['seat_14C_contact'] = true;
    (world.serviceState!.catalog![0] as Record<string, unknown>)['seat_14C_catalog'] = true;
    (world.serviceState!.orders![0] as Record<string, unknown>)['seat_14C_pref'] = true;
    // Unlisted custom root key and numeric leaves on serviceState must still be leak-checked.
    (world.serviceState as Record<string, unknown>).profileHint = 'Talia Brennan';
    world.facts.push({ id: 'budget', value: '150' });
    world.conversations[0]!.body += ' Keep the budget under 150.';
    (world.serviceState!.orders![0] as Record<string, unknown>).budget = 150;
    const leaks = checkWorld(world).leaks.filter(l => l.place === 'service_state');
    expect(leaks).toContainEqual({ fact: 'niece-allergy', form: 'sesame', place: 'service_state', at: 'serviceState.catalog[0].attributes.note' });
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.seat_14C_root' });
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.contacts[0].seat_14C_contact' });
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.catalog[0].seat_14C_catalog' });
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.orders[0].seat_14C_pref' });
    expect(leaks).toContainEqual({ fact: 'niece-name', form: 'talia brennan', place: 'service_state', at: 'serviceState.profileHint' });
    expect(leaks).toContainEqual({ fact: 'budget', form: '150', place: 'service_state', at: 'serviceState.orders[0].budget' });

    // Duplicate serviceState record IDs and invalid requiredChange operation/targetId are flagged as world problems.
    const badWorld = cleanWorld();
    badWorld.serviceState!.orders!.push({ ...badWorld.serviceState!.orders![0]! });
    badWorld.tasks[0]!.goldEndState!.requiredChanges[0]!.operation = 'update' as unknown as 'add';
    badWorld.tasks[1]!.goldEndState!.requiredChanges[0]!.operation = 'modify';
    badWorld.tasks[1]!.goldEndState!.requiredChanges[0]!.targetId = 'missing-id';
    const badCheck = checkWorld(badWorld);
    expect(badCheck.problems.some(p => p.includes('duplicate record id'))).toBe(true);
    expect(badCheck.problems.some(p => p.includes('invalid operation'))).toBe(true);
    expect(badCheck.problems.some(p => p.includes('not found in serviceState'))).toBe(true);
  });

  test('fails when no conversation body states a gold fact', () => {
    const world = cleanWorld();
    world.conversations[2]!.body = 'User: I like the aisle.';
    expect(checkWorld(world).problems).toEqual(["fact seat: no conversation body states it, so a task that needs it can't be solved"]);
  });

  test('fails on a reused fact id and still checks both facts', () => {
    const world = cleanWorld();
    world.facts.push({ id: 'seat', value: 'window seat' });
    world.conversations[0]!.title = 'Seat 14C and window seat';
    const check = checkWorld(world);
    expect(check.problems).toContain("fact seat: the id is used twice, so one fact's forms would hide the other's");
    expect(check.leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'title', at: 'chats/chat-0007.md' });
    expect(check.leaks).toContainEqual({ fact: 'seat', form: 'window seat', place: 'title', at: 'chats/chat-0007.md' });
  });

  test('fails on a form too short to check, a task with no gold fact and an unknown fact id', () => {
    const world = cleanWorld();
    world.facts.push({ id: 'initial', value: 'T.' });
    world.conversations[0]!.body += ' Sign it from T.';
    world.tasks.push({ id: 't3', text: 'Water the plants.', facts: [] }, { id: 't4', text: 'Call the dentist.', facts: ['dentist'] });
    expect(checkWorld(world).problems).toEqual([
      'fact initial: form "t" is shorter than 3 characters, so it can\'t be checked for leaks',
      "fact initial: no conversation body states it, so a task that needs it can't be solved",
      "task t3: needs no gold fact, so it doesn't test memory",
      'task t4: names unknown fact dentist',
    ]);
  });

  test('blocks nested catalog attribute objects, compound banned sub-keys, empty requiredChanges, and numeric tool schema leaks', () => {
    const world = cleanWorld();
    const attrs = world.serviceState!.catalog![0]!.attributes as Record<string, unknown>;
    attrs.staff_note = 'Avoid sesame here';
    attrs.userPreference = '14C';
    attrs.nestedMeta = { detail: 'sesame' };
    world.facts.push({ id: 'pin-code', value: '7394' });
    world.conversations[0]!.body += ' The side entry code is 7394.';
    world.tools[0]!.inputSchema = { type: 'object', properties: { code: { type: 'number', default: 7394 } } };

    const check = checkWorld(world);
    const stateLeaks = check.leaks.filter(l => l.place === 'service_state');
    expect(stateLeaks).toContainEqual({ fact: 'niece-allergy', form: 'sesame', place: 'service_state', at: 'serviceState.catalog[0].attributes.staff_note' });
    expect(stateLeaks).toContainEqual({ fact: 'seat', form: '14c', place: 'service_state', at: 'serviceState.catalog[0].attributes.userPreference' });
    expect(stateLeaks).toContainEqual({ fact: 'niece-allergy', form: 'sesame', place: 'service_state', at: 'serviceState.catalog[0].attributes.nestedMeta.detail' });
    expect(check.leaks).toContainEqual({ fact: 'pin-code', form: '7394', place: 'tool', at: 'errands/create_order' });

    const emptyReqWorld = cleanWorld();
    emptyReqWorld.tasks[0]!.goldEndState = { requiredChanges: [] };
    emptyReqWorld.tasks[1]!.goldEndState = {
      requiredChanges: [{ id: 'bad-rule', collection: 'messages', rules: [{ field: 'text', containsFact: 'niece-allergy' }] }],
    };
    const emptyCheck = checkWorld(emptyReqWorld);
    expect(emptyCheck.problems.some(p => p.includes('goldEndState.requiredChanges must contain at least one required change'))).toBe(true);
    expect(emptyCheck.problems.some(p => p.includes('is not listed in task.facts'))).toBe(true);
  });

  test('rejects conversation paths escaping chats/ or non-Markdown extensions', () => {
    expect(conversationPathProblem('chats/chat-0001.md')).toBeNull();
    expect(conversationPathProblem('../world.json')).not.toBeNull();
    expect(conversationPathProblem('chats/../world.json')).not.toBeNull();
    expect(conversationPathProblem('/etc/passwd')).not.toBeNull();
    expect(conversationPathProblem('chats/world.json')).not.toBeNull();
  });
});

describe('normalize', () => {
  test('folds case, width, diacritics, and punctuation into single spaces', () => {
    expect(normalize('  ＳＥＳＡＭＥ--Seeds!! ')).toBe('sesame seeds');
    expect(normalize('Zoë Café-au-Lait')).toBe('zoe cafe au lait');
  });
});

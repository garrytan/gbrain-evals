/**
 * Keyless unit tests for eval/runner/fix-contract-checks.ts: the status rules, the refusal mapping, the tool-result
 * parsing, the network guard's host test and the invented fixtures. The checks themselves need a gbrain build and an
 * engine, so they run through the runner (see its header), not here.
 */
import { describe, expect, test } from 'bun:test';
import {
  CONTRACT_CHECKS, ENGINE_NOT_SUPPORTED_BY_RUNNER, PENDING_ALL, SLOT_FACTS, checkStatus, exitCodeFor, expectThat, extractionStub,
  isLoopbackUrl, renderResults, runContractChecks, step, toolJson, type CheckResult, type CheckStep,
} from '../../eval/runner/fix-contract-checks.ts';

const s = (status: CheckStep['status']): CheckStep => ({ step: status, status, detail: '' });

describe('fix contract checks: status rules', () => {
  test('a check takes its worst step, and no steps is a fail', () => {
    expect(checkStatus([])).toBe('fail');
    expect(checkStatus([s('pass'), s('pass')])).toBe('pass');
    expect(checkStatus([s('pass'), s(ENGINE_NOT_SUPPORTED_BY_RUNNER)])).toBe(ENGINE_NOT_SUPPORTED_BY_RUNNER);
    expect(checkStatus([s(ENGINE_NOT_SUPPORTED_BY_RUNNER), s('fail'), s('pass')])).toBe('fail');
  });

  test('a failed check exits 1, and an engine refusal with no fail exits 69, never 0', () => {
    const r = (status: CheckResult['status']): CheckResult => ({ id: 'x', title: 'x', engine: 'pglite', status, ms: 0, steps: [] });
    expect(exitCodeFor([r('pass'), r(ENGINE_NOT_SUPPORTED_BY_RUNNER)])).toBe(69);
    expect(exitCodeFor([r('pass'), r('pass')])).toBe(0);
    expect(exitCodeFor([r(ENGINE_NOT_SUPPORTED_BY_RUNNER), r('fail')])).toBe(1);
    expect(exitCodeFor([r('pass'), r('fail')])).toBe(1);
    expect(renderResults([r(ENGINE_NOT_SUPPORTED_BY_RUNNER)])).toContain('ENGINE_NOT_SUPPORTED_BY_RUNNER');
  });

  test('step maps a typed engine refusal to engine_not_supported_by_runner and any other error to fail', async () => {
    const seen: CheckStep[] = [];
    const refused = await step('rust', (x) => seen.push(x), 'refused', async () => { throw Object.assign(new Error('raw_sql'), { code: 'engine_capability_missing' }); });
    const broken = await step('pglite', (x) => seen.push(x), 'broken', async () => { expectThat(false, 'count 5, expected 1'); });
    const held = await step('pglite', (x) => seen.push(x), 'held', async () => {});
    expect([refused.status, broken.status, held.status]).toEqual([ENGINE_NOT_SUPPORTED_BY_RUNNER, 'fail', 'pass']);
    expect(broken.detail).toBe('count 5, expected 1');
    expect(seen).toHaveLength(3);
  });

  test('a check that hangs past its limit fails, and a check that throws records a harness fail', async () => {
    const open = async () => ({ engine: {} as never, close: async () => {} });
    const results = await runContractChecks({
      kind: 'pglite', load: async <T,>() => ({}) as T, open,
      checks: [
        { id: 'hang', title: 'hang', pr: 1, timeoutMs: 20, run: () => new Promise(() => {}) },
        { id: 'throw', title: 'throw', pr: 1, run: async () => { throw new Error('boom'); } },
      ],
    });
    expect(results.map((r) => [r.id, r.status, r.steps[0]?.step])).toEqual([['hang', 'fail', 'time limit'], ['throw', 'fail', 'harness']]);
  });
});

describe('fix contract checks: helpers', () => {
  test('toolJson parses a result, throws on a tool error and keeps the engine refusal code', () => {
    expect(toolJson<{ count: number }>({ content: [{ text: '{"count":' }, { text: '1}' }] })).toEqual({ count: 1 });
    expect(() => toolJson({ isError: true, content: [{ text: '{"code":"permission_denied"}' }] })).toThrow('permission_denied');
    try {
      toolJson({ isError: true, content: [{ text: '{"code":"engine_capability_missing","message":"raw_sql"}' }] });
      throw new Error('unreachable');
    } catch (e) {
      expect((e as { code?: string }).code).toBe('engine_capability_missing');
    }
  });

  test('the network guard lets only loopback hosts through', () => {
    expect(isLoopbackUrl('http://127.0.0.1:5432/x')).toBe(true);
    expect(isLoopbackUrl('http://localhost/x')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:80/')).toBe(true);
    expect(isLoopbackUrl('https://api.example.com/v1/embeddings')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });

  test('the fixtures are invented and carry the pending markers', () => {
    const md = extractionStub('Public Stub', ['visibility: private']);
    expect(md).toContain('provenance: auto-extracted');
    expect(md).toContain('status: unverified');
    expect(md).toContain('visibility: private');
    expect(PENDING_ALL).toHaveLength(5);
    expect(Object.values(SLOT_FACTS).map((f) => f.day)).toEqual(['2025-06-06', '2025-12-30', '2026-03-30', '2026-06-15']);
    expect(SLOT_FACTS.C.value).toBeNull();
  });

  test('each check names the gbrain pull request whose contract it pins', () => {
    expect(CONTRACT_CHECKS.map((c) => [c.id, c.pr])).toEqual([['extraction-pending-reader-policy', 11233], ['slot-close-at-unslotted-transition', 11084]]);
  });
});

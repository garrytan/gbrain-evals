/**
 * Pinned counted results for the sb2-03 Phase 2 confirmation (GST-5534): both published verdicts and summaries recompute
 * from the committed reports, the receipts hash what is committed, and nothing public carries spend or machine paths.
 * Keyless: no provider is ever called.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMMITTED_DATASET_SHA256 } from '../../eval/benchmarks/session-start-memory/loader.ts';
import {
  CONFIRMATION_PREREGISTRATION,
  deriveConfirmationVerdict,
  renderConfirmationSummary,
} from '../../eval/runner/session-start-memory.ts';

const ROOT = join(import.meta.dir, '../..');
const DIR = join(ROOT, 'docs/benchmarks/2026-12-07-session-start-memory-confirmation');
const PAGE = join(ROOT, 'docs/benchmarks/2026-12-07-session-start-memory-confirmation.md');
const COUNTED_COMMIT = '2b5fe8fa8f4623e80401adbc4f3bc6fd0b211b1a';
const read = (rel: string) => readFileSync(join(DIR, rel), 'utf8');
const json = (rel: string) => JSON.parse(read(rel));
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('committed sb2-03 Phase 2 counted confirmation results', () => {
  const finalRaw = read('final/records/report.json');
  const finalSha = sha256(finalRaw);
  const finalReport = JSON.parse(finalRaw);

  test('the final verdict and summary recompute byte-for-byte from final/records/report.json', () => {
    const verdict = deriveConfirmationVerdict(finalReport, { reportSha256: finalSha });
    expect(verdict).toEqual(json('final/confirmation-verdict.json'));
    expect(renderConfirmationSummary(verdict)).toBe(read('final/summary.md'));
    expect(verdict.phase).toBe('final');
    expect(verdict.repeats_run).toEqual([1, 2, 3, 4]);
    expect(verdict.decision).toBe('PENDING_JUDGE_CHECK');
    expect(finalReport.trials).toHaveLength(800);
  });

  test('the judge-checked call recomputes from the final report and the committed panel labels', () => {
    const jc = json('judge-check/records/report.json').judge_check;
    expect(jc.source_report_sha256).toBe(finalSha);
    expect(jc.status).toBe('passed');
    const verdict = deriveConfirmationVerdict(finalReport, {
      reportSha256: finalSha,
      judgeCheck: {
        status: jc.status,
        detail: jc.checks
          .map((c: { judge_model: string; check: { passes: boolean; failures: string[] } }) =>
            `${c.judge_model}: ${c.check.passes ? 'pass' : c.check.failures.join('; ')}`)
          .join(' | '),
        per_arm: Object.fromEntries(jc.checks.map((c: { judge_model: string; per_arm: unknown }) => [c.judge_model, c.per_arm])),
      },
    });
    expect(verdict).toEqual(json('judge-check/confirmation-verdict.json'));
    expect(renderConfirmationSummary(verdict)).toBe(read('judge-check/summary.md'));
    expect(verdict.decision).toBe('FLIP_DEFAULT_TO_RECENCY_HEAD');
    expect(verdict.failed_gates).toEqual([]);
    expect(verdict.primary.lift_passed).toBe(true);
    for (const c of jc.checks) {
      expect(c.check.items).toBe(238);
      expect(c.check.voters.some((v: string) => v.startsWith('gemini:'))).toBe(c.judge_model !== 'anthropic:claude-opus-5-5');
    }
  });

  test('the interim look read CONTINUE with no failed gate', () => {
    const look = json('final/interim-look.json');
    expect(look.phase).toBe('interim');
    expect(look.repeats_run).toEqual([1, 2]);
    expect(look.interim.decision).toBe('CONTINUE');
    expect(look.failed_gates).toEqual([]);
    expect(look.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
  });

  test('receipts hash the committed reports and attest the preregistration on main', () => {
    const finalReceipt = json('final/receipt-public.json');
    const jcReceipt = json('judge-check/receipt-public.json');
    expect(finalReceipt.hashes.report_sha256).toBe(finalSha);
    expect(finalReceipt.hashes.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(jcReceipt.hashes.source_report_sha256).toBe(finalSha);
    expect(jcReceipt.publishable).toBe(true);
    for (const r of [finalReceipt, jcReceipt]) {
      expect(r.preregistration_attestation.preregistration).toBe(CONFIRMATION_PREREGISTRATION);
      expect(r.preregistration_attestation.preregistration_commit).toBe(COUNTED_COMMIT);
      expect(r.preregistration_attestation.runner_commit).toBe(COUNTED_COMMIT);
      expect(r.preregistration_attestation.on_origin).toBe(true);
      expect(r.cost).toBeUndefined();
      expect(r.ledger).toBeUndefined();
    }
  });

  test('public artifacts carry no spend, cap, ledger path or machine path, and the page carries its call and disclosure', () => {
    const forbidden = /(\/home\/|\/workspace\/|program_cap_usd|window_cap_usd|budget_usd|cost_usd|\.sqlite)/;
    const files = [
      'final/records/report.json',
      'final/confirmation-verdict.json',
      'final/interim-look.json',
      'final/summary.md',
      'final/receipt-public.json',
      'judge-check/records/report.json',
      'judge-check/confirmation-verdict.json',
      'judge-check/summary.md',
      'judge-check/receipt-public.json',
    ];
    for (const f of files) {
      expect(existsSync(join(DIR, f))).toBe(true);
      expect(read(f)).not.toMatch(forbidden);
    }
    const page = readFileSync(PAGE, 'utf8');
    expect(page).not.toMatch(forbidden);
    expect(page).not.toMatch(/\$\s?\d/);
    expect(page).toMatch(/^Settled call: gbrain flips `context\.hot_memory\.ranking` to `recency_head` by default/m);
    expect(page).toContain('checked by a model panel, not people');
    expect(page).toContain("gbrain is Garry Tan's own project.");
  });
});

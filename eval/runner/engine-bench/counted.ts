/**
 * Counted or development run, for the engine-bench stages. A stage run is counted unless `--dev` is passed. A counted
 * run refuses to start unless `--prereg` names a committed, unchanged preregistration that is on origin, unless the
 * observed judge model IDs match the preregistration (empty for deterministic E1-E3 suites), and unless the machine's
 * load average is at most 2. The returned fields go into the stage receipt as they are, so eval/runner/prereg.ts can
 * check the attestation against the experiment's preregistration and eval-gates.ts can verify judge_model_check.
 */
import { loadavg } from 'node:os';
import { attestCountedRunWithJudges, type Attestation, type JudgeModelCheck } from '../prereg.ts';

export const ENGINE_BENCH_NO_JUDGE_REASON = 'deterministic E1-E3 retrieval/contract suites; no LLM judge';

export interface CountedRun {
  counted: boolean;
  preregistration_attestation: Attestation | null;
  judge_model_check?: JudgeModelCheck | null;
}

export interface CountedRunOptions {
  observedJudges?: readonly string[];
  requireDeclaredJudges?: boolean;
  allowSnapshotSuffix?: boolean;
  entryId?: string;
  stageUsesNoJudge?: boolean;
  judgeReason?: string;
  now?: Date;
}

export function deterministicNoJudgeCheck(
  now = new Date(),
  reason = ENGINE_BENCH_NO_JUDGE_REASON,
): JudgeModelCheck {
  return {
    model_judge: false,
    preregistered_judges: [],
    observed_judges: [],
    matched: true,
    checked_at: now.toISOString(),
    reason,
  };
}

export function countedRun(
  argv: string[],
  repoRoot: string,
  load = loadavg()[0],
  options: CountedRunOptions = {},
): CountedRun {
  if (argv.includes('--dev')) return { counted: false, preregistration_attestation: null };
  const i = argv.indexOf('--prereg');
  const path = i >= 0 ? argv[i + 1] : argv.find(a => a.startsWith('--prereg='))?.slice('--prereg='.length);
  if (!path) throw new Error('A counted run needs --prereg <committed preregistration>; pass --dev for an uncounted run.');
  const { preregistration_attestation, judge_model_check } = attestCountedRunWithJudges(
    path,
    options.observedJudges ?? [],
    {
      cwd: repoRoot,
      now: options.now,
      requireDeclared: options.requireDeclaredJudges,
      allowSnapshotSuffix: options.allowSnapshotSuffix,
      entryId: options.entryId,
      stageUsesNoJudge: options.stageUsesNoJudge ?? (options.observedJudges === undefined),
      reason: options.judgeReason ?? ENGINE_BENCH_NO_JUDGE_REASON,
    },
  );
  if (load > 2) throw new Error(`load average ${load.toFixed(2)} is above 2 at launch; a counted run needs the machine to itself`);
  return { counted: true, preregistration_attestation, judge_model_check };
}

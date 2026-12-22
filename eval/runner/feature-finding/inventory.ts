/**
 * Actual garrytan/gbrain-evals Runner, Manifest, Correction & Eligible Historical Backfill Inventory.
 *
 * Scans the live checkout deterministically offline with zero private trace replay.
 * Cross-links peer suite evidence strictly by pointer rather than repeating or copying it.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { CANONICAL_SKILL_SHA256, CANONICAL_SKILL_VERSION, GBRAIN_EVALS_ADAPTER_VERSION } from './contract.ts';

export interface BackfillStudyEntry {
  study_id: string;
  path: string;
  date_prefix: string | null;
  eligibility: 'eligible_with_traces' | 'eligible_summary_only' | 'stopped_or_censored' | 'non_count_metadata';
  has_records_dir: boolean;
  has_report_json: boolean;
  has_receipt_json: boolean;
  stopped_or_censored: boolean;
  denominators: {
    eligible_trials: number | null;
    inspected_traces: number | null;
    missing_evidence: number | null;
    distinct_tasks: number | null;
    repeated_scenarios: number | null;
  };
  correction_referenced: boolean;
  trace_files: string[];
  notes: string;
}

export interface RepoBackfillInventory {
  schema_version: '1.0.0';
  suite: 'gbrain-evals';
  generated_at_utc: string;
  skill_pin: {
    name: 'eval-feature-finding';
    version: typeof CANONICAL_SKILL_VERSION;
    sha256: typeof CANONICAL_SKILL_SHA256;
    adapter_version: typeof GBRAIN_EVALS_ADAPTER_VERSION;
  };
  runners: {
    terminal_entrypoints: string[];
    runner_scripts_count: number;
    runner_subdirs: string[];
    nightly_files: string[];
    weekly_line_files: string[];
    sota_files: string[];
    workload_suites: string[];
    standalone_suites: string[];
    helper_scripts: string[];
  };
  manifests: {
    receipts_manifest_path: string;
    receipts_manifest_entries: number;
    lanes_registry_path: string;
    lanes_suites_count: number;
    category_registry_path: string;
    preregistrations_count: number;
    shootout_results_files: string[];
  };
  correction_paths: Array<{ path: string; role: string }>;
  cross_suite_pointers: {
    harness_evals_pointer_ref: string;
    gstack_evals_pointer_ref: string;
    canonical_skill_dir_env: string;
    private_replay_performed: false;
  };
  backfill_summary: {
    total_benchmark_dirs: number;
    eligible_with_traces: number;
    eligible_summary_only: number;
    stopped_or_censored: number;
    non_count_metadata: number;
    studies_with_corrections: number;
    known_aggregate_denominators: {
      eligible_trials: number;
      inspected_traces: number;
      missing_evidence: number;
    };
  };
  studies: BackfillStudyEntry[];
}

function listFiles(dir: string, repoRoot: string, extFilter?: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .filter((f) => {
      const full = join(dir, f);
      return statSync(full).isFile() && (!extFilter || f.endsWith(extFilter));
    })
    .map((f) => relative(repoRoot, join(dir, f)))
    .sort();
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .filter((f) => !f.startsWith('.') && statSync(join(dir, f)).isDirectory());
}

function countJsonlLines(filePath: string): number {
  try {
    const raw = readFileSync(filePath, 'utf8');
    let n = 0;
    for (const line of raw.split('\n')) {
      if (line.trim().length > 0) n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

export function buildRepoBackfillInventory(
  repoRoot: string = process.cwd(),
  nowUtc: string = new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
): RepoBackfillInventory {
  const root = resolve(repoRoot);
  const runnerDir = join(root, 'eval/runner');
  const runnerTopScripts = listFiles(runnerDir, root, '.ts');
  const runnerSubdirs = listDirs(runnerDir);
  const nightlyFiles = listFiles(join(runnerDir, 'nightly'), root, '.ts');
  const weeklyLineFiles = listFiles(join(runnerDir, 'weekly-line'), root, '.ts');
  const sotaFiles = listFiles(join(runnerDir, 'sota'), root, '.ts');
  const workloadSuites = listFiles(join(root, 'eval/workload-suites'), root, '.ts');
  const standaloneSuites = listDirs(join(root, 'eval/suites')).map((d) => `eval/suites/${d}`);
  const helperScripts = listFiles(join(root, 'scripts'), root);

  const receiptsManifestPath = 'docs/receipts-manifest.json';
  let receiptsEntries = 0;
  if (existsSync(join(root, receiptsManifestPath))) {
    const rm = JSON.parse(readFileSync(join(root, receiptsManifestPath), 'utf8')) as { entries?: unknown[] };
    receiptsEntries = Array.isArray(rm.entries) ? rm.entries.length : 0;
  }

  const lanesRegistryPath = 'eval/lanes/registry.json';
  let lanesCount = 0;
  if (existsSync(join(root, lanesRegistryPath))) {
    const lr = JSON.parse(readFileSync(join(root, lanesRegistryPath), 'utf8')) as { suites?: unknown[] };
    lanesCount = Array.isArray(lr.suites) ? lr.suites.length : 0;
  }

  const preregDir = join(root, 'docs/benchmarks/preregistrations.d');
  const preregCount = existsSync(preregDir)
    ? readdirSync(preregDir).sort().filter((f) => f.endsWith('.json')).length
    : 0;

  const shootoutFiles = listFiles(join(root, 'results/shootout'), root);

  const correctionsMdPath = join(root, 'docs/corrections.md');
  const correctionsText = existsSync(correctionsMdPath) ? readFileSync(correctionsMdPath, 'utf8') : '';

  const candidateCorrectionPaths: Array<{ path: string; role: string }> = [
    { path: 'docs/corrections.md', role: 'Authoritative ledger of invalidated, overstated, or superseded published numbers' },
    { path: 'eval/workload-suites/corrections.ts', role: 'Workload suite testing fact correction & supersession behavior' },
    { path: 'eval/workload-suites/correction-adapters.ts', role: 'Adapter bridge for correction workload suite' },
    { path: 'eval/runner/q1/rejudge-rule.ts', role: 'Rejudge rule and correction supersession logic for Q1 cells' },
    { path: 'eval/runner/q1/rejudge-systems.ts', role: 'Cross-system rejudging pipeline' },
    { path: 'eval/runner/sota/fixlist.ts', role: 'SOTA fixlist tracking invalidated/fixed benchmark entries' },
    { path: 'eval/runner/refresh-barrier/rescore.ts', role: 'Deterministic offline rescore path for refresh-barrier' },
    { path: 'eval/runner/a4-s4-rescore.ts', role: 'Offline rescore path for A4/S4 abstention runs' },
    { path: 'eval/runner/reading-notes-recount.ts', role: 'Opaque-ID recount path superseding leaked session IDs' },
    { path: 'scripts/correct-historical-chart-labels.py', role: 'Historical chart label correction script' },
  ].filter((c) => existsSync(join(root, c.path)));

  const benchmarksRoot = join(root, 'docs/benchmarks');
  const benchDirs = existsSync(benchmarksRoot)
    ? listDirs(benchmarksRoot).filter((d) => d !== 'preregistrations.d')
    : [];

  const studies: BackfillStudyEntry[] = [];
  let sumEligible = 0;
  let sumInspected = 0;
  let sumMissing = 0;

  for (const dirName of benchDirs) {
    const abs = join(benchmarksRoot, dirName);
    const rel = relative(root, abs);
    const entries = readdirSync(abs).sort();
    const recordsDir = join(abs, 'records');
    const hasRecordsDir = existsSync(recordsDir) && statSync(recordsDir).isDirectory();
    const hasReportJson = existsSync(join(abs, 'report.json'));
    const receiptFiles = entries.filter((f) => f.includes('receipt') && f.endsWith('.json'));
    const hasReceiptJson = receiptFiles.length > 0;
    const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(dirName);
    const datePrefix = dateMatch ? dateMatch[1]! : null;
    const correctionReferenced = correctionsText.includes(dirName);

    const traceFiles: string[] = [];
    if (hasRecordsDir) {
      for (const rf of readdirSync(recordsDir).sort()) {
        traceFiles.push(relative(root, join(recordsDir, rf)));
      }
    }

    let stopped = dirName.includes('stop') || existsSync(join(abs, 'stage0a-outcomes.json'));
    let eligibleTrials: number | null = null;
    let inspectedTraces: number | null = null;
    let missingEvidence: number | null = null;
    let distinctTasks: number | null = null;
    let repeatedScenarios: number | null = null;
    let notes = '';

    if (existsSync(join(abs, 'stage0a-outcomes.json'))) {
      const s0 = JSON.parse(readFileSync(join(abs, 'stage0a-outcomes.json'), 'utf8')) as { status?: string };
      stopped = true;
      eligibleTrials = 0;
      inspectedTraces = 0;
      missingEvidence = 0;
      distinctTasks = 0;
      repeatedScenarios = 0;
      notes = `Early-stopped / censored study (${s0.status ?? 'stopped_stage0a'})`;
    } else if (hasRecordsDir && existsSync(join(recordsDir, 'results.jsonl'))) {
      const n = countJsonlLines(join(recordsDir, 'results.jsonl'));
      eligibleTrials = n;
      inspectedTraces = n;
      missingEvidence = 0;
      if (hasReportJson) {
        try {
          const rep = JSON.parse(readFileSync(join(abs, 'report.json'), 'utf8')) as {
            benchmark?: { tasks_total?: number; repeats?: number; total_counted_runs?: number };
          };
          if (typeof rep.benchmark?.total_counted_runs === 'number') {
            eligibleTrials = rep.benchmark.total_counted_runs;
            missingEvidence = Math.max(0, eligibleTrials - inspectedTraces);
          }
          if (typeof rep.benchmark?.tasks_total === 'number') {
            distinctTasks = rep.benchmark.tasks_total;
            repeatedScenarios = (rep.benchmark?.repeats ?? 1) > 1 ? rep.benchmark.tasks_total : 0;
          }
        } catch {
          // Keep JSONL line counts if report.json lacks benchmark block.
        }
      }
      notes = 'Per-trial JSONL traces present under records/results.jsonl';
    } else if (hasRecordsDir && existsSync(join(recordsDir, 'judgments.jsonl'))) {
      const nJud = countJsonlLines(join(recordsDir, 'judgments.jsonl'));
      const nRet = existsSync(join(recordsDir, 'retrievals.jsonl'))
        ? countJsonlLines(join(recordsDir, 'retrievals.jsonl'))
        : 0;
      eligibleTrials = nJud;
      inspectedTraces = nRet > 0 ? nJud : 0;
      missingEvidence = nRet > 0 ? 0 : nJud;
      distinctTasks = nRet > 0 ? nRet : null;
      repeatedScenarios = nRet > 0 && nJud > nRet ? nRet : 0;
      notes = nRet > 0
        ? 'Paired retrieval + judgment JSONL traces present under records/'
        : 'Judgment rows present; retrieval traces missing (recorded as missing_evidence, not zero)';
    } else if (hasReceiptJson) {
      let tot = 0;
      let sc = 0;
      for (const rf of receiptFiles) {
        try {
          const rj = JSON.parse(readFileSync(join(abs, rf), 'utf8')) as {
            n_total?: number;
            n_scored?: number;
            run_status?: string;
          };
          if (typeof rj.n_total === 'number') tot += rj.n_total;
          if (typeof rj.n_scored === 'number') sc += rj.n_scored;
          if (rj.run_status && rj.run_status !== 'completed') stopped = true;
        } catch {
          // Non-WS0 receipt shape; leave summary-only.
        }
      }
      if (tot > 0) {
        eligibleTrials = tot;
        inspectedTraces = hasRecordsDir ? sc : 0;
        missingEvidence = hasRecordsDir ? Math.max(0, tot - sc) : tot;
      }
      notes = hasRecordsDir ? 'Receipt + records directory present' : 'Summary receipt only (no per-trial traces in repo)';
    } else if (hasReportJson) {
      notes = 'Summary report.json only (per-trial traces not stored in repo; missing evidence tracked as unknown)';
    } else {
      notes = 'Historical artifact directory without structured records/ or receipt JSON';
    }

    let eligibility: BackfillStudyEntry['eligibility'];
    if (stopped) {
      eligibility = 'stopped_or_censored';
    } else if (hasRecordsDir && traceFiles.length > 0) {
      eligibility = 'eligible_with_traces';
    } else if (hasReportJson || hasReceiptJson) {
      eligibility = 'eligible_summary_only';
    } else {
      eligibility = 'non_count_metadata';
    }

    if (eligibleTrials !== null) sumEligible += eligibleTrials;
    if (inspectedTraces !== null) sumInspected += inspectedTraces;
    if (missingEvidence !== null) sumMissing += missingEvidence;

    studies.push({
      study_id: basename(abs),
      path: rel,
      date_prefix: datePrefix,
      eligibility,
      has_records_dir: hasRecordsDir,
      has_report_json: hasReportJson,
      has_receipt_json: hasReceiptJson,
      stopped_or_censored: stopped,
      denominators: {
        eligible_trials: eligibleTrials,
        inspected_traces: inspectedTraces,
        missing_evidence: missingEvidence,
        distinct_tasks: distinctTasks,
        repeated_scenarios: repeatedScenarios,
      },
      correction_referenced: correctionReferenced,
      trace_files: traceFiles,
      notes,
    });
  }

  return {
    schema_version: '1.0.0',
    suite: 'gbrain-evals',
    generated_at_utc: nowUtc,
    skill_pin: {
      name: 'eval-feature-finding',
      version: CANONICAL_SKILL_VERSION,
      sha256: CANONICAL_SKILL_SHA256,
      adapter_version: GBRAIN_EVALS_ADAPTER_VERSION,
    },
    runners: {
      terminal_entrypoints: [
        'eval/runner/all.ts',
        'eval/runner/receipt.ts',
        'eval/runner/nightly/run.ts',
        'eval/runner/weekly-line/runner.ts',
        'eval/runner/multi-adapter.ts',
        'eval/workload-suites/cli.ts',
        'eval/runner/feature-finding/cli.ts',
      ],
      runner_scripts_count: runnerTopScripts.length,
      runner_subdirs: runnerSubdirs,
      nightly_files: nightlyFiles,
      weekly_line_files: weeklyLineFiles,
      sota_files: sotaFiles,
      workload_suites: workloadSuites,
      standalone_suites: standaloneSuites,
      helper_scripts: helperScripts,
    },
    manifests: {
      receipts_manifest_path: receiptsManifestPath,
      receipts_manifest_entries: receiptsEntries,
      lanes_registry_path: lanesRegistryPath,
      lanes_suites_count: lanesCount,
      category_registry_path: 'eval/registry.ts',
      preregistrations_count: preregCount,
      shootout_results_files: shootoutFiles,
    },
    correction_paths: candidateCorrectionPaths,
    cross_suite_pointers: {
      harness_evals_pointer_ref:
        process.env.EVAL_FEATURE_FINDING_HARNESS_POINTER ?? 'pointer-only:g-harness-evals',
      gstack_evals_pointer_ref:
        process.env.EVAL_FEATURE_FINDING_GSTACK_POINTER ?? 'pointer-only:gstack-evals',
      canonical_skill_dir_env: 'EVAL_FEATURE_FINDING_SKILL_DIR',
      private_replay_performed: false,
    },
    backfill_summary: {
      total_benchmark_dirs: benchDirs.length,
      eligible_with_traces: studies.filter((s) => s.eligibility === 'eligible_with_traces').length,
      eligible_summary_only: studies.filter((s) => s.eligibility === 'eligible_summary_only').length,
      stopped_or_censored: studies.filter((s) => s.eligibility === 'stopped_or_censored').length,
      non_count_metadata: studies.filter((s) => s.eligibility === 'non_count_metadata').length,
      studies_with_corrections: studies.filter((s) => s.correction_referenced).length,
      known_aggregate_denominators: {
        eligible_trials: sumEligible,
        inspected_traces: sumInspected,
        missing_evidence: sumMissing,
      },
    },
    studies,
  };
}

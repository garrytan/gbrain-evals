/**
 * Statistical sizing formula and strengthened no-memory pilot gate for past-chat-actions.
 *
 * Item 5 (Resizing threshold formula): exact Connor (1987) clustered paired-binary power formula
 * using the O'Brien-Fleming final critical value z_alpha = 1.98, 80% power z_beta = Phi^-1(0.80),
 * m = 4 tasks per world, and design effect DEFF = 1 + (m - 1) * rho = 1.2 (rho = 1/15).
 * Also exposes the conservative null-variance approximation for side-by-side auditability.
 *
 * Item 6 (No-memory pilot gate): strengthened from 8 tasks/reader to 24 tasks/reader (6 pilot-seed
 * worlds x 4 task kinds; 72 pooled runs across 3 readers) with exact one-sided 95% Clopper-Pearson
 * upper bound < 20% pooled, per-reader <= 4/24 (16.7%), per-task < 2/3 readers solving without memory,
 * and per-task-kind <= 25%.
 */

export const BASE_WORLDS = 42;
export const TASKS_PER_WORLD = 4;
export const BASE_TASKS = BASE_WORLDS * TASKS_PER_WORLD; // 168
export const OBRIEN_FLEMING_FINAL_Z = 1.98;
export const POWER_80_Z = 0.8416212335729143; // Phi^-1(0.80)
export const DEFAULT_DEFF = 1.2; // 1 + (4 - 1) * (1 / 15)
export const TARGET_MDD = 0.15; // 15 percentage points
export const RESIZE_DISCORDANCE_TRIGGER = 0.40;
export const DEFAULT_READERS = 3;

export interface SizingOptions {
  zAlpha?: number;
  zBeta?: number;
  deff?: number;
  tasksPerWorld?: number;
  baseWorlds?: number;
  targetMdd?: number;
  readers?: number;
}

export interface ResizingPlan {
  discordance: number;
  triggered: boolean;
  worlds: number;
  tasks: number;
  exactRequiredTasks: number;
  basePerReaderMdd: number;
  finalPerReaderMdd: number;
  finalPrimaryMddR05: number;
  baseConservativeNullMdd: number;
}

function assertUnitRate(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(name + ' must be a finite number in [0, 1] (got ' + value + ')');
  }
}

/**
 * Exact closed-form per-reader Minimum Detectable Difference (MDD, as a proportion in [0, 1])
 * under Connor's (1987) clustered paired-binary normal approximation:
 *   zAlpha * sqrt(d) + zBeta * sqrt(d - delta^2) = delta * sqrt(m * W / DEFF).
 * Solving the quadratic in delta yields:
 *   delta = sqrt(d) * (zAlpha * K + zBeta * sqrt(K^2 + zBeta^2 - zAlpha^2)) / (K^2 + zBeta^2),
 * where K = sqrt(m * W / DEFF).
 */
export function perReaderMdd(worlds: number, discordance: number, opts: SizingOptions = {}): number {
  if (!Number.isInteger(worlds) || worlds < 1) {
    throw new RangeError('worlds must be a positive integer (got ' + worlds + ')');
  }
  assertUnitRate('discordance', discordance);
  if (discordance === 0) return 0;

  const zAlpha = opts.zAlpha ?? OBRIEN_FLEMING_FINAL_Z;
  const zBeta = opts.zBeta ?? POWER_80_Z;
  const deff = opts.deff ?? DEFAULT_DEFF;
  const tasksPerWorld = opts.tasksPerWorld ?? TASKS_PER_WORLD;
  const kSq = (tasksPerWorld * worlds) / deff;
  const disc = kSq + zBeta * zBeta - zAlpha * zAlpha;
  if (disc <= 0) return Math.sqrt(discordance);

  const k = Math.sqrt(kSq);
  const delta = (Math.sqrt(discordance) * (zAlpha * k + zBeta * Math.sqrt(disc))) / (kSq + zBeta * zBeta);
  return Math.min(1, delta);
}

/**
 * Conservative null-variance paired MDD approximation:
 *   (zAlpha + zBeta) * sqrt(DEFF * d / (m * W)).
 * Gives 15.08 pp (rounds to 15.1) at W = 42, d = 0.40, zAlpha = 1.98, zBeta = 0.8416.
 */
export function conservativeNullVarianceMdd(worlds: number, discordance: number, opts: SizingOptions = {}): number {
  if (!Number.isInteger(worlds) || worlds < 1) {
    throw new RangeError('worlds must be a positive integer (got ' + worlds + ')');
  }
  assertUnitRate('discordance', discordance);
  const zAlpha = opts.zAlpha ?? OBRIEN_FLEMING_FINAL_Z;
  const zBeta = opts.zBeta ?? POWER_80_Z;
  const deff = opts.deff ?? DEFAULT_DEFF;
  const tasksPerWorld = opts.tasksPerWorld ?? TASKS_PER_WORLD;
  return (zAlpha + zBeta) * Math.sqrt((deff * discordance) / (tasksPerWorld * worlds));
}

/**
 * Primary-comparison MDD averaged equally over R readers whose paired task differences have
 * pairwise correlation r (at r = 0.5 and R = 3, scales per-reader MDD by sqrt(2/3)).
 */
export function primaryMdd(
  worlds: number,
  discordance: number,
  readerCorrelation = 0.5,
  opts: SizingOptions = {},
): number {
  assertUnitRate('readerCorrelation', readerCorrelation);
  const readers = opts.readers ?? DEFAULT_READERS;
  const scale = Math.sqrt((1 + (readers - 1) * readerCorrelation) / readers);
  return perReaderMdd(worlds, discordance, opts) * scale;
}

/**
 * Compute exact required worlds (in whole worlds of 4 tasks, never below 42) so per-reader MDD <= targetMdd
 * under Connor's (1987) clustered paired-binary formula:
 *   N_req(d) = DEFF * (zAlpha * sqrt(d) + zBeta * sqrt(max(0, d - targetMdd^2)))^2 / targetMdd^2
 *   W_req(d) = max(baseWorlds, ceil(N_req(d) / tasksPerWorld)).
 */
export function computeResizingPlan(pilotDiscordance: number, opts: SizingOptions = {}): ResizingPlan {
  assertUnitRate('pilotDiscordance', pilotDiscordance);
  const zAlpha = opts.zAlpha ?? OBRIEN_FLEMING_FINAL_Z;
  const zBeta = opts.zBeta ?? POWER_80_Z;
  const deff = opts.deff ?? DEFAULT_DEFF;
  const tasksPerWorld = opts.tasksPerWorld ?? TASKS_PER_WORLD;
  const baseWorlds = opts.baseWorlds ?? BASE_WORLDS;
  const targetMdd = opts.targetMdd ?? TARGET_MDD;

  const basePerReaderMdd = perReaderMdd(baseWorlds, pilotDiscordance, opts);
  const baseConservativeNullMdd = conservativeNullVarianceMdd(baseWorlds, pilotDiscordance, opts);
  const nonNullTerm = Math.sqrt(Math.max(0, pilotDiscordance - targetMdd * targetMdd));
  const exactRequiredTasks =
    (deff * Math.pow(zAlpha * Math.sqrt(pilotDiscordance) + zBeta * nonNullTerm, 2)) / (targetMdd * targetMdd);
  const triggered = pilotDiscordance > RESIZE_DISCORDANCE_TRIGGER && basePerReaderMdd > targetMdd;
  let worlds = triggered ? Math.max(baseWorlds, Math.ceil(exactRequiredTasks / tasksPerWorld)) : baseWorlds;
  while (triggered && perReaderMdd(worlds, pilotDiscordance, opts) > targetMdd) {
    worlds += 1;
  }

  return {
    discordance: pilotDiscordance,
    triggered,
    worlds,
    tasks: worlds * tasksPerWorld,
    exactRequiredTasks,
    basePerReaderMdd,
    finalPerReaderMdd: perReaderMdd(worlds, pilotDiscordance, opts),
    finalPrimaryMddR05: primaryMdd(worlds, pilotDiscordance, 0.5, opts),
    baseConservativeNullMdd,
  };
}

// ─── Strengthened No-Memory Pilot Gate (Item 6) ─────────────────────

export const DEFAULT_NO_MEMORY_READERS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;
export const NO_MEMORY_TASK_KINDS = ['one-fact', 'two-hop', 'changed-fact', 'constraint'] as const;
export type NoMemoryTaskKind = (typeof NO_MEMORY_TASK_KINDS)[number];
const VALID_TASK_KINDS = new Set<string>(NO_MEMORY_TASK_KINDS);

export const NO_MEMORY_PILOT_GATE = {
  /** All 3 active readers under test must complete the no-memory gate (3 x 24 = 72 runs). */
  minReaders: 3,
  /** Upgraded from 8 to exact 24 tasks per reader (3 pilot worlds + 3 extra pilot-seed probe worlds). */
  exactTasksPerReader: 24,
  /** Alias preserved for existing callers; exactTasksPerReader is enforced strictly (neither <24 nor >24). */
  minTasksPerReader: 24,
  /** Exact 6 shared tasks per task kind across the 6 pilot-seed worlds (4 kinds x 6 = 24). */
  exactTasksPerKind: 6,
  /** Maximum per-reader absolute pass count without memory (at most 4 of 24). */
  maxPerReaderPasses: 4,
  /** Maximum per-reader pass rate without memory (at most 4 of 24 = 16.7%, strictly below 20%). */
  maxPerReaderPassRate: 4 / 24,
  /** Maximum exact one-sided 95% Clopper-Pearson upper confidence bound pooled across all readers. */
  maxPooledUpperBound95: 0.20,
  /** Maximum readers allowed to pass any single task without memory (>= 2 flags guessable distractors). */
  maxReadersSolvingSameTask: 1,
  /** Maximum pooled pass rate within any single task kind (one-fact, two-hop, changed-fact, constraint). */
  maxPerTaskKindPassRate: 0.25,
  /** Maximum harness/infrastructure error rate across attempted no-memory runs. */
  maxInfraErrorRate: 0.05,
} as const;

export interface NoMemoryPilotRun {
  reader: string;
  taskId: string;
  taskKind: NoMemoryTaskKind;
  pass: boolean;
  infraError?: boolean;
}

export interface NoMemoryPilotGateResult {
  pass: boolean;
  totalAttempted: number;
  infraErrorCount: number;
  infraErrorRate: number;
  totalRuns: number;
  totalPasses: number;
  pooledPassRate: number;
  pooledUpperBound95: number;
  byReader: Record<string, { total: number; passes: number; rate: number }>;
  byTaskKind: Record<string, { total: number; passes: number; rate: number }>;
  guessableTaskIds: string[];
  reasons: string[];
}

function logGamma(z: number): number {
  const coeffs = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const x = z - 1;
  let a = coeffs[0]!;
  for (let i = 1; i < coeffs.length; i++) a += coeffs[i]! / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

function binomialCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  const logN = logGamma(n + 1);
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    const logTerm = logN - logGamma(i + 1) - logGamma(n - i + 1) + i * logP + (n - i) * logQ;
    sum += Math.exp(logTerm);
  }
  return sum;
}

/** Exact one-sided (1 - alpha) Clopper-Pearson upper confidence bound for k successes in n Bernoulli trials. */
export function clopperPearsonUpperOneSided(successes: number, trials: number, alpha = 0.05): number {
  if (!Number.isInteger(trials) || trials < 1) throw new RangeError('trials must be a positive integer');
  if (!Number.isInteger(successes) || successes < 0 || successes > trials) {
    throw new RangeError('successes must be an integer in [0, trials]');
  }
  if (successes >= trials) return 1;
  if (successes === 0) return 1 - Math.pow(alpha, 1 / trials);
  let lo = successes / trials;
  let hi = 1;
  for (let iter = 0; iter < 64; iter++) {
    const mid = 0.5 * (lo + hi);
    if (binomialCdf(successes, trials, mid) > alpha) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Evaluate the strengthened no-memory pilot gate (24 tasks per reader across 6 pilot-seed worlds,
 * 72 pooled runs across 3 readers). Rejects underpowered runs, high per-reader rates, pooled 95%
 * Clopper-Pearson upper bound >= 20%, multi-reader guessable tasks, or weak task-kind distractors.
 */
export interface NoMemoryPilotGateOptions {
  /** Exact reader roster required for the no-memory gate (defaults to the 3 active models under test). */
  expectedReaders?: readonly string[];
}

export function evaluateNoMemoryPilotGate(
  runs: readonly NoMemoryPilotRun[],
  options: NoMemoryPilotGateOptions = {},
): NoMemoryPilotGateResult {
  const expectedReaders = [...new Set(options.expectedReaders ?? DEFAULT_NO_MEMORY_READERS)].sort();
  const expectedReaderSet = new Set(expectedReaders);
  const reasons: string[] = [];
  const byReader: Record<string, { total: number; passes: number; rate: number }> = {};
  const byTaskKind: Record<string, { total: number; passes: number; rate: number }> = {};
  const taskReadersPassed = new Map<string, Set<string>>();
  const readerAllTasks = new Map<string, Set<string>>();
  const readerScoredTasks = new Map<string, Set<string>>();
  const taskKindById = new Map<string, string>();
  const allTasksUnion = new Set<string>();

  const totalAttempted = runs.length;
  let infraErrorCount = 0;
  let totalRuns = 0;
  let totalPasses = 0;

  for (const run of runs) {
    const allSeen = readerAllTasks.get(run.reader) ?? new Set<string>();
    if (allSeen.has(run.taskId)) {
      reasons.push('duplicate no-memory run for reader ' + run.reader + ' on task ' + run.taskId);
    }
    allSeen.add(run.taskId);
    readerAllTasks.set(run.reader, allSeen);
    allTasksUnion.add(run.taskId);

    const rawKind = typeof run.taskKind === 'string' ? run.taskKind : '';
    if (!VALID_TASK_KINDS.has(rawKind)) {
      reasons.push('no-memory run for reader ' + run.reader + ' on task ' + run.taskId + ' is missing a valid taskKind');
    } else {
      const existingKind = taskKindById.get(run.taskId);
      if (existingKind && existingKind !== rawKind) {
        reasons.push('inconsistent taskKind for task ' + run.taskId + ': ' + existingKind + ' vs ' + rawKind);
      }
      taskKindById.set(run.taskId, rawKind);
    }

    if (run.infraError === true) {
      infraErrorCount += 1;
      if (!(run.reader in byReader)) byReader[run.reader] = { total: 0, passes: 0, rate: 0 };
      continue;
    }

    totalRuns += 1;
    if (run.pass) totalPasses += 1;
    const r = byReader[run.reader] ?? { total: 0, passes: 0, rate: 0 };
    r.total += 1;
    if (run.pass) r.passes += 1;
    byReader[run.reader] = r;

    const scoredSeen = readerScoredTasks.get(run.reader) ?? new Set<string>();
    scoredSeen.add(run.taskId);
    readerScoredTasks.set(run.reader, scoredSeen);

    if (VALID_TASK_KINDS.has(rawKind)) {
      const k = byTaskKind[rawKind] ?? { total: 0, passes: 0, rate: 0 };
      k.total += 1;
      if (run.pass) k.passes += 1;
      byTaskKind[rawKind] = k;
    }
    if (run.pass) {
      const passedSet = taskReadersPassed.get(run.taskId) ?? new Set<string>();
      passedSet.add(run.reader);
      taskReadersPassed.set(run.taskId, passedSet);
    }
  }

  const infraErrorRate = totalAttempted > 0 ? infraErrorCount / totalAttempted : 0;
  if (infraErrorRate > NO_MEMORY_PILOT_GATE.maxInfraErrorRate + 1e-12) {
    reasons.push(
      'no-memory infra error rate ' + (infraErrorRate * 100).toFixed(1) + '% (' +
      infraErrorCount + '/' + totalAttempted + ') exceeds ' + (NO_MEMORY_PILOT_GATE.maxInfraErrorRate * 100).toFixed(0) + '% cap',
    );
  }

  const pooledPassRate = totalRuns > 0 ? totalPasses / totalRuns : 1;
  const pooledUpperBound95 = totalRuns > 0 ? clopperPearsonUpperOneSided(totalPasses, totalRuns, 0.05) : 1;

  const readers = Object.keys(byReader).sort();
  if (expectedReaders.length < NO_MEMORY_PILOT_GATE.minReaders) {
    reasons.push(
      'no-memory pilot gate requires at least ' + NO_MEMORY_PILOT_GATE.minReaders + ' expected readers (got ' + expectedReaders.length + ')',
    );
  }
  const missingReaders = expectedReaders.filter(r => !(r in byReader));
  if (missingReaders.length > 0) {
    reasons.push('missing required no-memory roster reader(s): ' + missingReaders.join(', '));
  }
  const unexpectedReaders = readers.filter(r => !expectedReaderSet.has(r));
  if (unexpectedReaders.length > 0) {
    reasons.push('unexpected extra no-memory reader(s) outside active roster: ' + unexpectedReaders.join(', '));
  }
  if (allTasksUnion.size !== NO_MEMORY_PILOT_GATE.exactTasksPerReader) {
    reasons.push(
      'no-memory pilot gate requires exactly ' + NO_MEMORY_PILOT_GATE.exactTasksPerReader +
      ' shared tasks (got ' + allTasksUnion.size + ')',
    );
  }
  const scoredTasksUnion = new Set<string>();
  for (const s of readerScoredTasks.values()) {
    for (const id of s) scoredTasksUnion.add(id);
  }
  for (const reader of readers) {
    const stats = byReader[reader]!;
    stats.rate = stats.total > 0 ? stats.passes / stats.total : 1;
    const attemptedCount = readerAllTasks.get(reader)?.size ?? 0;
    if (attemptedCount !== NO_MEMORY_PILOT_GATE.exactTasksPerReader) {
      reasons.push(
        'reader ' + reader + ' attempted ' + attemptedCount + ' no-memory tasks (exact ' +
        NO_MEMORY_PILOT_GATE.exactTasksPerReader + ' required)',
      );
    }
    if (stats.total !== NO_MEMORY_PILOT_GATE.exactTasksPerReader) {
      reasons.push(
        'reader ' + reader + ' scored ' + stats.total + ' no-memory tasks (exact ' +
        NO_MEMORY_PILOT_GATE.exactTasksPerReader + ' required)',
      );
    }
    if (stats.passes > NO_MEMORY_PILOT_GATE.maxPerReaderPasses) {
      reasons.push(
        'reader ' + reader + ' passed ' + stats.passes + ' no-memory tasks (maximum ' +
        NO_MEMORY_PILOT_GATE.maxPerReaderPasses + ' passes allowed)',
      );
    }
    if (stats.rate > NO_MEMORY_PILOT_GATE.maxPerReaderPassRate + 1e-12) {
      reasons.push(
        'reader ' + reader + ' no-memory pass rate ' + (stats.rate * 100).toFixed(1) + '% (' +
        stats.passes + '/' + stats.total + ') exceeds ' + (NO_MEMORY_PILOT_GATE.maxPerReaderPassRate * 100).toFixed(1) + '% cap',
      );
    }
    const rScored = readerScoredTasks.get(reader) ?? new Set<string>();
    const missingScored = [...scoredTasksUnion].filter(id => !rScored.has(id)).sort();
    if (missingScored.length > 0) {
      reasons.push('reader ' + reader + ' is missing shared scored no-memory task(s): ' + missingScored.slice(0, 5).join(', '));
    }
  }

  if (totalRuns > 0 && pooledUpperBound95 >= NO_MEMORY_PILOT_GATE.maxPooledUpperBound95) {
    reasons.push(
      'pooled one-sided 95% Clopper-Pearson upper bound ' + (pooledUpperBound95 * 100).toFixed(1) + '% (' +
      totalPasses + '/' + totalRuns + ') is not below ' + (NO_MEMORY_PILOT_GATE.maxPooledUpperBound95 * 100).toFixed(0) + '%',
    );
  }

  const guessableTaskIds: string[] = [];
  for (const [taskId, passedReaders] of [...taskReadersPassed.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (passedReaders.size > NO_MEMORY_PILOT_GATE.maxReadersSolvingSameTask) {
      guessableTaskIds.push(taskId);
      reasons.push(
        'task ' + taskId + ' passed without memory on ' + passedReaders.size + ' readers (' +
        [...passedReaders].sort().join(', ') + '); distractors are too guessable',
      );
    }
  }

  const taskCountByKind = new Map<string, number>();
  for (const kind of taskKindById.values()) {
    taskCountByKind.set(kind, (taskCountByKind.get(kind) ?? 0) + 1);
  }
  for (const kind of NO_MEMORY_TASK_KINDS) {
    const kindTasks = taskCountByKind.get(kind) ?? 0;
    if (kindTasks !== NO_MEMORY_PILOT_GATE.exactTasksPerKind) {
      reasons.push(
        'task kind ' + kind + ' has ' + kindTasks + ' shared tasks (exact ' +
        NO_MEMORY_PILOT_GATE.exactTasksPerKind + ' required)',
      );
    }
    const stats = byTaskKind[kind];
    if (!stats || stats.total === 0) {
      reasons.push('no scored no-memory runs present for task kind ' + kind);
      continue;
    }
    stats.rate = stats.passes / stats.total;
    if (stats.rate > NO_MEMORY_PILOT_GATE.maxPerTaskKindPassRate + 1e-12) {
      reasons.push(
        'task kind ' + kind + ' pooled no-memory pass rate ' + (stats.rate * 100).toFixed(1) + '% (' +
        stats.passes + '/' + stats.total + ') exceeds ' + (NO_MEMORY_PILOT_GATE.maxPerTaskKindPassRate * 100).toFixed(0) + '%',
      );
    }
  }

  return {
    pass: reasons.length === 0,
    totalAttempted,
    infraErrorCount,
    infraErrorRate,
    totalRuns,
    totalPasses,
    pooledPassRate,
    pooledUpperBound95,
    byReader,
    byTaskKind,
    guessableTaskIds,
    reasons,
  };
}

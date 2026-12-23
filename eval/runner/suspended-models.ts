/**
 * The models no provider call may use (CLAUDE.md "Choose models"): gpt-4o in every variant, with no exception, and
 * gpt-5.4-mini. The shared chat client, the budget ledger's paid-request guard, the metering proxy (the harness's own
 * reader, judge and agent calls) and the batch lane refuse them before anything is sent. A compared system's own calls
 * through its proxy slot are tested as shipped and are not refused. Cached replies and keyless fakes are not provider
 * calls. A model that is only out of date is sent, with one warning per process (warnIfSuperseded).
 */
import { STAND_INS } from './frontier-models.ts';
import { bareModelId, supersededModelProblem, suspendedModelProblem } from './model-defaults.ts';

/** Why a provider call on `model` is refused, or null. The harm: paid spend, and a published number, on a retired model. */
export function suspendedCallProblem(model: string): string | null {
  if (bareModelId(model).split('/').pop() === 'gpt-5.4-mini') return `${model}: gpt-5.4-mini is never run (CLAUDE.md "Choose models"); the ledger keeps its price only to cost published Cat 40 rows`;
  const problem = suspendedModelProblem(model);
  return problem && `${problem}. Use the newest model of its family (eval/runner/frontier-models.json)`;
}

const warned = new Set<string>();
/** Warns once per process and model when a paid call uses a model that is no longer its family's newest, or a new one that still borrows an older model's price or limits. */
export function warnIfSuperseded(model: string, warn: (line: string) => void = line => console.error(line)): void {
  if (warned.has(model)) return;
  warned.add(model);
  for (const s of STAND_INS) if (bareModelId(s.id) === bareModelId(model)) warn(`warning: ${s.note}; add its own`);
  const problem = supersededModelProblem(model);
  if (!problem) return;
  warn(`warning: ${problem}; a new run uses the newest unless it reproduces a dated study`);
}

/** Refuses a memory-qa reading run whose benchmark has no default reader or judge. */
export function noQaDefault(benchmark: string, flag: '--reader' | '--judge'): never {
  throw new Error(`${flag} is required: benchmark ${benchmark} has no default ${flag.slice(2)}`);
}

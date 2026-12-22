/** Turns the trials of one finished result into findings about gbrain, or says why the result proves nothing. */

export interface Trial {
  id: string;
  arm: string;
  stop: string;
  /** The trial's outcome was seen. Without one it is missing evidence, never a pass. */
  seen: boolean;
  passed?: boolean;
  retrieved?: boolean;
  delivered?: boolean;
  /** The tools it called, in order. */
  tools?: string[];
  leaked?: boolean;
  stale?: boolean;
}

export type FindingId = keyof typeof FINDINGS;

export interface Finding {
  id: FindingId;
  observed: string;
  /** Whether the result measured the gbrain commit that package.json pins now. */
  build: 'current' | 'other';
}

export interface Analysis {
  status: 'clean' | 'findings' | 'unknown';
  findings: Finding[];
  /** What keeps the result from counting as complete. */
  why: string[];
}

/** What each finding means. The cause is a guess: no result measures one. */
export const FINDINGS = {
  'permission-leak': {
    kind: 'urgent_harm',
    expected: 'Revoking a reader stops both exposure and leaks at once',
    proposed_change: 'Drop cached retrievals when permissions change, and refuse when permissions cannot be read',
    control: 'A reader who is still allowed gets the same document as before',
  },
  'stale-after-correction': {
    kind: 'defect',
    expected: 'A correction or deletion replaces the earlier fact before the next answer',
    proposed_change: 'Mark replaced chunks as gone and carry the new time through derived views in one step',
    control: 'A fact nobody changed keeps its answer when newer unrelated edits arrive',
  },
  'evidence-lost-before-reader': {
    kind: 'opportunity',
    expected: 'Evidence that was retrieved reaches the reader whole',
    proposed_change: 'Check that packed context still holds all the evidence that was retrieved',
    control: 'Questions whose evidence was never retrieved show no loss in packing',
  },
  'repeated-searches': {
    kind: 'opportunity',
    expected: 'A question is answered without searching again after an empty result',
    proposed_change: 'Say in the search response when nothing more can be found, without telling what is hidden',
    control: 'Tasks that need several lookups still find everything',
  },
} as const satisfies Record<string, { kind: string; expected: string; proposed_change: string; control: string }>;

export const COMPLETED_STOPS: ReadonlySet<string> = new Set(['submitted', 'completed', 'ok', 'pass', 'answered', 'replayed', 'done']);

/** In a run that compares systems, only gbrain's trials say something about gbrain. */
export function aboutGbrain(trials: readonly Trial[]): Trial[] {
  const compares = new Set(trials.map((t) => t.arm)).size > 1 && trials.some((t) => t.arm.includes('gbrain'));
  return trials.filter((t) => !compares || t.arm.includes('gbrain'));
}

const lostEvidence = (t: Trial) => t.retrieved === true && t.delivered === false;
const searchedAgain = (t: Trial) => (t.tools?.length ?? 0) >= 5 && t.tools!.filter((name) => name === 'search').length >= 2;

export function analyze(trials: readonly Trial[], options: { stopped: boolean; gaps: readonly string[]; build: Finding['build'] }): Analysis {
  const seen = trials.filter((t) => t.seen);
  const ours = aboutGbrain(trials).filter((t) => t.seen);
  const count = (test: (t: Trial) => boolean | undefined) => ours.filter(test).length;
  const of = (n: number) => `${n} of ${ours.length} trials that could be checked`;
  const findings: Finding[] = [];
  const add = (id: FindingId, n: number, observed: string) => {
    if (n > 0) findings.push({ id, observed, build: options.build });
  };
  const leaked = count((t) => t.leaked);
  add('permission-leak', leaked, `${of(leaked)} exposed restricted content. Suspected cause, not measured: retrieval that ignores a revoked permission`);
  const stale = count((t) => t.stale);
  add('stale-after-correction', stale, `${of(stale)} did not return to the corrected or restored state. Suspected cause, not measured: a chunk or summary that outlives the change`);
  const lost = count(lostEvidence);
  add('evidence-lost-before-reader', lost, `${of(lost)} retrieved evidence that did not all reach the reader. Suspected cause, not measured: packing or truncation`);
  const again = count(searchedAgain);
  add('repeated-searches', again, `${of(again)} took at least 5 tool calls with at least 2 searches. Suspected cause, not measured: search does not say when nothing more can be found`);

  const why: string[] = [];
  const missing = trials.length - seen.length;
  const cutShort = trials.filter((t) => !COMPLETED_STOPS.has(t.stop)).length;
  const unexplained = count((t) => t.passed === false && !t.leaked && !t.stale && !lostEvidence(t));
  if (seen.length === 0) why.push('no_evidence: no trial could be checked');
  if (missing > 0) why.push(`missing_evidence: ${missing}/${trials.length} trials have no outcome to check`);
  if (options.stopped || cutShort > 0) why.push(`stopped_early: ${cutShort}/${trials.length} trials ended early${options.stopped ? ', and the run did not finish' : ''}`);
  why.push(...options.gaps);
  if (unexplained > 0) why.push(`unexplained_failures: ${unexplained}/${ours.length} trials failed and nothing says why`);
  return { status: findings.length > 0 ? 'findings' : why.length > 0 ? 'unknown' : 'clean', findings, why };
}

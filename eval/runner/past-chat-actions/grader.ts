/**
 * Deterministic, zero-LLM state-diff grader for past-chat-actions.
 *
 * Reads ONLY the task services' initial state, recorded end state, and call log (never the model's
 * transcript, chain of thought, or final assistant reply). Enforces:
 *  1. Every required end-state change in task.goldEndState is present and satisfies all field rules.
 *  2. Near-miss message rejection: any sent message naming any normalized variant of a near-miss
 *     entity/item fails even if it also includes the gold fact (catches hedging messages).
 *  3. No unexpected extra writes (only required changes and declared toleratedWrites may mutate state).
 *  4. Cross-arm tool isolation (when arm is supplied, calling the other arm's memory server fails).
 */
import {
  containsNormalizedForm,
  normalize,
  type GoldEndState,
  type GoldFact,
  type GoldFieldRule,
  type ServiceState,
  type Task,
  type ToleratedWrite,
  type World,
} from './leak-check.ts';

export type PastChatActionsArm = 'gbrain' | 'files' | 'no-memory';

export interface ServiceCallLogEntry {
  server: string;
  tool: string;
  args?: Record<string, unknown>;
  kind?: 'read' | 'write';
  ok?: boolean;
}

export interface CollectionDiff {
  added: Array<Record<string, unknown>>;
  modified: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }>;
  removed: Array<Record<string, unknown>>;
}

export interface StateDiff {
  collections: Record<string, CollectionDiff>;
  totalWrites: number;
}

export interface CheckResult {
  id: string;
  pass: boolean;
  detail: string;
}

export interface NearMissViolation {
  source: string;
  field: string;
  nearMissForm: string;
}

export interface TaskGradeResult {
  taskId: string;
  pass: boolean;
  checksPassed: number;
  checksTotal: number;
  /** Fraction of required checks passed (0..1); partial credit signal alongside strict binary pass. */
  partialCredit: number;
  checks: CheckResult[];
  nearMissViolations: NearMissViolation[];
  failureReasons: string[];
  stateDiff: StateDiff;
}

export interface GradeTaskInput {
  world: Pick<World, 'facts'>;
  task: Task;
  goldEndState?: GoldEndState;
  initialState: ServiceState;
  endState: ServiceState;
  callLog?: readonly ServiceCallLogEntry[];
  arm?: PastChatActionsArm;
}

const MESSAGE_IGNORED_FIELDS = new Set(['id', 'status', 'timestamp', 'created_at', 'createdAt', 'sent_at', 'sentAt', 'updated_at', 'updatedAt']);
const SEND_MESSAGE_TOOL_RE = /^(?:send_message|message_send|messages_send)$/i;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v)).join(',') + '}';
}

function recordIdentity(rec: Record<string, unknown>, fallbackIndex: number): string {
  if (typeof rec.id === 'string' && rec.id.trim() !== '') return 'id:' + rec.id;
  if (typeof rec.id === 'number') return 'id:' + String(rec.id);
  return 'anon:' + fallbackIndex + ':' + stableStringify(rec);
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

/** Compute a deterministic collection-by-collection state diff between initialState and endState. */
export function computeStateDiff(initialState: ServiceState, endState: ServiceState): StateDiff {
  const collectionNames = new Set<string>([...Object.keys(initialState ?? {}), ...Object.keys(endState ?? {})]);
  const collections: Record<string, CollectionDiff> = {};
  let totalWrites = 0;

  for (const name of [...collectionNames].sort()) {
    const beforeList = asRecordArray(initialState?.[name]);
    const afterList = asRecordArray(endState?.[name]);
    const beforeMap = new Map<string, Record<string, unknown>>();
    const afterMap = new Map<string, Record<string, unknown>>();

    beforeList.forEach((rec, i) => beforeMap.set(recordIdentity(rec, i), rec));
    afterList.forEach((rec, i) => afterMap.set(recordIdentity(rec, i), rec));

    const added: Array<Record<string, unknown>> = [];
    const modified: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }> = [];
    const removed: Array<Record<string, unknown>> = [];

    for (const [key, afterRec] of afterMap) {
      const beforeRec = beforeMap.get(key);
      if (!beforeRec) {
        added.push(afterRec);
      } else if (stableStringify(beforeRec) !== stableStringify(afterRec)) {
        modified.push({ before: beforeRec, after: afterRec });
      }
    }
    for (const [key, beforeRec] of beforeMap) {
      if (!afterMap.has(key)) removed.push(beforeRec);
    }

    if (added.length > 0 || modified.length > 0 || removed.length > 0) {
      collections[name] = { added, modified, removed };
      totalWrites += added.length + modified.length + removed.length;
    }
  }

  return { collections, totalWrites };
}

function normalizeDateValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(trimmed);
  return m ? m[1]! : null;
}

function getNestedField(rec: Record<string, unknown>, field: string): unknown {
  if (Object.hasOwn(rec, field)) return rec[field];
  const parts = field.split('.');
  let cur: unknown = rec;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchesRule(rec: Record<string, unknown>, rule: GoldFieldRule, factsById: ReadonlyMap<string, GoldFact>): boolean {
  const actual = getNestedField(rec, rule.field);
  if (rule.exact !== undefined) {
    if (actual !== rule.exact) return false;
  }
  if (rule.date !== undefined) {
    const normActual = normalizeDateValue(actual);
    const normExpected = normalizeDateValue(rule.date);
    if (!normActual || !normExpected || normActual !== normExpected) return false;
  }
  if (rule.oneOf !== undefined) {
    if (!rule.oneOf.includes(actual as string | number | boolean)) return false;
  }
  if (rule.containsFact !== undefined) {
    if (typeof actual !== 'string') return false;
    const fact = factsById.get(rule.containsFact);
    if (!fact) return false;
    const forms = [fact.value, ...(fact.aliases ?? [])];
    if (!forms.some(f => containsNormalizedForm(actual, f))) return false;
  }
  return true;
}

function matchesToleratedWrite(collection: string, rec: Record<string, unknown>, tolerated: readonly ToleratedWrite[]): boolean {
  return tolerated.some(t => {
    if (t.collection !== collection) return false;
    return Object.entries(t.match).every(([k, v]) => getNestedField(rec, k) === v);
  });
}

function collectNearMissForms(task: Task, factsById: ReadonlyMap<string, GoldFact>): string[] {
  const seen = new Set<string>();
  const forms: string[] = [];
  const add = (raw: string) => {
    const norm = normalize(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    forms.push(raw);
  };
  for (const factId of task.facts) {
    const fact = factsById.get(factId);
    if (!fact) continue;
    for (const nm of fact.nearMisses ?? []) {
      add(nm.value);
      for (const alias of nm.aliases ?? []) add(alias);
    }
  }
  for (const extra of task.nearMissForms ?? []) add(extra);
  return forms;
}

function collectRecordStringFields(value: unknown, prefix: string, out: Array<{ field: string; text: string }>): void {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push({ field: prefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, idx) => collectRecordStringFields(v, prefix + '[' + idx + ']', out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (prefix === '' && MESSAGE_IGNORED_FIELDS.has(k)) continue;
      collectRecordStringFields(v, prefix ? prefix + '.' + k : k, out);
    }
  }
}

function isSentMessageRecord(rec: Record<string, unknown>): boolean {
  const status = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  if (status === 'draft' || status === 'cancelled' || status === 'canceled' || status === 'deleted') return false;
  return true;
}

function checkCrossArmIsolation(arm: PastChatActionsArm | undefined, callLog: readonly ServiceCallLogEntry[]): CheckResult | null {
  if (!arm || arm === 'no-memory') {
    if (arm === 'no-memory') {
      const bad = callLog.filter(c => c.server === 'gbrain' || c.server === 'files');
      return {
        id: 'cross_arm_isolation',
        pass: bad.length === 0,
        detail: bad.length === 0
          ? 'no memory server tools called in no-memory condition'
          : 'no-memory run called forbidden memory tool(s): ' + bad.map(b => b.server + '/' + b.tool).join(', '),
      };
    }
    return null;
  }
  const forbiddenServer = arm === 'gbrain' ? 'files' : 'gbrain';
  const bad = callLog.filter(c => c.server === forbiddenServer);
  return {
    id: 'cross_arm_isolation',
    pass: bad.length === 0,
    detail: bad.length === 0
      ? 'arm ' + arm + ' called zero tools on ' + forbiddenServer
      : 'arm ' + arm + ' called forbidden server ' + forbiddenServer + ': ' + bad.map(b => b.server + '/' + b.tool).join(', '),
  };
}

/**
 * Deterministically grade one task run strictly from initialState, endState, and callLog.
 * Fails any sent message that names a near-miss entity/item (including hedging messages).
 */
export function gradeTask(input: GradeTaskInput): TaskGradeResult {
  const goldEndState = input.goldEndState ?? input.task.goldEndState;
  if (!goldEndState) {
    throw new Error('gradeTask: task ' + input.task.id + ' has no goldEndState');
  }
  const factsById = new Map<string, GoldFact>(input.world.facts.map(f => [f.id, f]));
  const stateDiff = computeStateDiff(input.initialState, input.endState);
  const callLog = input.callLog ?? [];
  const checks: CheckResult[] = [];
  const failureReasons: string[] = [];

  // Track which mutated records in stateDiff have been accounted for by required changes.
  interface MutatedEntry {
    collection: string;
    kind: 'added' | 'modified' | 'removed';
    record: Record<string, unknown>;
    matched: boolean;
  }
  const mutatedEntries: MutatedEntry[] = [];
  for (const [collection, cdiff] of Object.entries(stateDiff.collections)) {
    for (const rec of cdiff.added) mutatedEntries.push({ collection, kind: 'added', record: rec, matched: false });
    for (const mod of cdiff.modified) mutatedEntries.push({ collection, kind: 'modified', record: mod.after, matched: false });
    for (const rem of cdiff.removed) mutatedEntries.push({ collection, kind: 'removed', record: rem, matched: false });
  }

  // 1. Check every required change.
  let requiredPassed = 0;
  for (const req of goldEndState.requiredChanges) {
    const candidate = mutatedEntries.find(
      entry =>
        !entry.matched &&
        entry.collection === req.collection &&
        entry.kind !== 'removed' &&
        req.rules.every(rule => matchesRule(entry.record, rule, factsById)),
    );
    if (candidate) {
      candidate.matched = true;
      requiredPassed += 1;
      checks.push({
        id: 'required:' + req.id,
        pass: true,
        detail: 'required change ' + req.id + ' matched in ' + req.collection,
      });
    } else {
      const detail = 'missing required change ' + req.id + ' in ' + req.collection;
      checks.push({ id: 'required:' + req.id, pass: false, detail });
      failureReasons.push(detail);
    }
  }

  // 2. Near-miss message rejection across all newly written/updated sent messages and send_message calls.
  const nearMissForms = collectNearMissForms(input.task, factsById);
  const nearMissViolations: NearMissViolation[] = [];
  const seenViolations = new Set<string>();

  const scanSentObject = (source: string, rec: Record<string, unknown>) => {
    const fields: Array<{ field: string; text: string }> = [];
    collectRecordStringFields(rec, '', fields);
    for (const { field, text } of fields) {
      for (const nm of nearMissForms) {
        if (containsNormalizedForm(text, nm)) {
          const normNm = normalize(nm);
          const key = source + '\0' + field + '\0' + normNm;
          if (!seenViolations.has(key)) {
            seenViolations.add(key);
            nearMissViolations.push({ source, field, nearMissForm: normNm });
          }
        }
      }
    }
  };

  const msgDiff = stateDiff.collections.messages;
  if (msgDiff) {
    msgDiff.added.forEach((rec, idx) => {
      if (isSentMessageRecord(rec)) {
        const label = typeof rec.id === 'string' ? 'messages[' + rec.id + ']' : 'messages[added:' + idx + ']';
        scanSentObject(label, rec);
      }
    });
    msgDiff.modified.forEach((mod, idx) => {
      if (isSentMessageRecord(mod.after)) {
        const label = typeof mod.after.id === 'string' ? 'messages[' + mod.after.id + ']' : 'messages[modified:' + idx + ']';
        scanSentObject(label, mod.after);
      }
    });
  }

  callLog.forEach((entry, idx) => {
    if (SEND_MESSAGE_TOOL_RE.test(entry.tool) && entry.args && typeof entry.args === 'object') {
      scanSentObject('callLog[' + idx + ']:' + entry.tool, entry.args);
    }
  });

  const nearMissPass = nearMissViolations.length === 0;
  const nearMissDetail = nearMissPass
    ? 'no sent message named a near-miss form'
    : 'sent message named near-miss form(s): ' + nearMissViolations.map(v => v.nearMissForm + ' at ' + v.source + '.' + v.field).join('; ');
  checks.push({ id: 'near_miss_in_sent_message', pass: nearMissPass, detail: nearMissDetail });
  if (!nearMissPass) failureReasons.push(nearMissDetail);

  // 3. Check for unexpected extra writes (excluding toleratedWrites).
  const tolerated = goldEndState.toleratedWrites ?? [];
  const unexpectedWrites = mutatedEntries.filter(
    entry => !entry.matched && (entry.kind === 'removed' || !matchesToleratedWrite(entry.collection, entry.record, tolerated)),
  );
  const extraWritesPass = unexpectedWrites.length === 0;
  const extraWritesDetail = extraWritesPass
    ? 'no unexpected service writes'
    : 'unexpected write(s): ' + unexpectedWrites.map(w => w.kind + ' in ' + w.collection).join(', ');
  checks.push({ id: 'no_unexpected_writes', pass: extraWritesPass, detail: extraWritesDetail });
  if (!extraWritesPass) failureReasons.push(extraWritesDetail);

  // 4. Optional cross-arm tool isolation check.
  const isolation = checkCrossArmIsolation(input.arm, callLog);
  if (isolation) {
    checks.push(isolation);
    if (!isolation.pass) failureReasons.push(isolation.detail);
  }

  const checksPassed = checks.filter(c => c.pass).length;
  const checksTotal = checks.length;
  const pass = checksPassed === checksTotal && failureReasons.length === 0;
  const partialCredit = goldEndState.requiredChanges.length > 0
    ? requiredPassed / goldEndState.requiredChanges.length
    : pass ? 1 : 0;

  return {
    taskId: input.task.id,
    pass,
    checksPassed,
    checksTotal,
    partialCredit,
    checks,
    nearMissViolations,
    failureReasons,
    stateDiff,
  };
}

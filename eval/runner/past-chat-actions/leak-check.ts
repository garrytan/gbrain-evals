/**
 * Past-chat actions: the leak check every generated world must pass before any arm sees it.
 *
 * The eval asks an agent to finish a consumer task (book, order, schedule, message) whose required personal facts
 * appear only in the person's past conversations. A fact that also shows up in a conversation's title or file name,
 * in the task text, in any tool's name, description or input schema, or in unallowlisted task-service starting state
 * can be found without reading a conversation, so the task no longer measures memory. checkWorld reports every
 * such leak, every gold fact that no conversation body states (an unsolvable task), and any conversation path that
 * escapes chats/. Preregistration: docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md.
 *
 * Matching folds Unicode compatibility width, diacritics/accents (NFKD + combining mark removal + common Latin
 * ligature/letter folds), case, punctuation, English plurals/possessives, and intra-word connector/alphanumeric
 * separators (e.g. '14-C', '14 C', '14_C', '14/C' <-> '14C'; 'peanuts' <-> 'peanut'; 'Zoë' <-> 'Zoe') while
 * preserving whole-word boundaries ('214C' and '214-C' do not match '14C').
 */

export type ServiceStateAllowlistScope = 'catalog-option' | 'contact-directory';

export interface NearMissForm {
  /** Near-miss entity/value that fits the request text but breaks a gold fact. */
  value: string;
  /** Optional extra surface forms for the near miss. */
  aliases?: string[];
}

export interface GoldFact {
  id: string;
  /** The fact as the grader needs it, such as 'sesame' or '14C'. */
  value: string;
  /** Other surface forms of the same fact, such as 'March 3' and 'Mar 3' for a date. */
  aliases?: string[];
  /**
   * Optional narrow allowlist for neutral starting service-state option pools:
   * - 'catalog-option': permitted only in serviceState.catalog[i].{id,name,attributes,tags,options}
   *   when that item's category has at least 3 catalog items (>= 2 distractors).
   * - 'contact-directory': permitted only in serviceState.contacts[i].{name,email,phone,handle}
   *   when serviceState.contacts has at least 3 entries (>= 2 distractors).
   */
  allowedInServiceState?: ServiceStateAllowlistScope[];
  /** Optional near-miss values associated with this fact (used by grader near-miss rejection). */
  nearMisses?: NearMissForm[];
}

export interface Conversation {
  /** Path of the conversation file relative to the world's folder; must stay inside chats/. */
  file: string;
  title: string;
  body: string;
}

export interface GoldFieldRule {
  field: string;
  exact?: string | number | boolean;
  date?: string;
  oneOf?: ReadonlyArray<string | number | boolean>;
  /** Fact id whose normalized form (or variant) must appear as a whole word in this field. */
  containsFact?: string;
  /** At least one of these normalized whole-word forms must appear in this string field. */
  containsAny?: readonly string[];
  /** None of these normalized whole-word forms may appear in this string field. */
  notContainsAny?: readonly string[];
}

export interface RequiredChange {
  id: string;
  collection: string;
  /** Expected state mutation kind: 'add' (default) requires a new record; 'modify' requires updating an existing record. */
  operation?: 'add' | 'modify';
  /** When operation is 'modify', optional existing record id that must be updated. */
  targetId?: string;
  rules: GoldFieldRule[];
}

export interface ToleratedWrite {
  collection: string;
  /** Exact field values that identify a tolerated extra write (for example, { status: 'draft' }). */
  match: Record<string, string | number | boolean>;
}

export interface GoldEndState {
  requiredChanges: RequiredChange[];
  toleratedWrites?: ToleratedWrite[];
}

export interface Task {
  id: string;
  /** The request exactly as the agent receives it. */
  text: string;
  /** Ids of the gold facts the task needs. */
  facts: string[];
  /** Optional task kind tag (one-fact, two-hop, changed-fact, constraint). */
  kind?: 'one-fact' | 'two-hop' | 'changed-fact' | 'constraint';
  /** Optional additional task-specific near-miss surface forms rejected in sent messages. */
  nearMissForms?: string[];
  /** Optional deterministic gold end state evaluated by the state-diff grader. */
  goldEndState?: GoldEndState;
}

/** One tool as an MCP server lists it. */
export interface ToolListing {
  server: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ServiceContact {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  handle?: string;
  relationship?: string;
  notes?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface ServiceCatalogItem {
  id: string;
  category: string;
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  tags?: string[];
  options?: string[];
  [key: string]: unknown;
}

export interface ServiceState {
  contacts?: ServiceContact[];
  calendar?: Array<Record<string, unknown>>;
  orders?: Array<Record<string, unknown>>;
  bookings?: Array<Record<string, unknown>>;
  messages?: Array<Record<string, unknown>>;
  reminders?: Array<Record<string, unknown>>;
  catalog?: ServiceCatalogItem[];
  [key: string]: unknown;
}

export interface World {
  id: string;
  facts: GoldFact[];
  conversations: Conversation[];
  tasks: Task[];
  tools: ToolListing[];
  /** Starting state of the deterministic task services, leak-checked before any arm runs. */
  serviceState?: ServiceState;
}

export type LeakPlace = 'title' | 'filename' | 'task' | 'tool' | 'service_state';

export interface Leak {
  fact: string;
  form: string;
  place: LeakPlace;
  /** The conversation file, task id, server/tool, or serviceState path that leaks it. */
  at: string;
}

export interface WorldCheck {
  leaks: Leak[];
  problems: string[];
}

export interface CheckWorldOptions {
  /** Require world.serviceState to be present (default true so starting state cannot be silently skipped). */
  requireServiceState?: boolean;
}

export const MIN_FORM_LENGTH = 3;
export const MIN_SERVICE_OPTION_POOL_SIZE = 3;

const LATIN_FOLDS: Readonly<Record<string, string>> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
};

const LATIN_FOLD_RE = /[ßæœøłđðþ]/gu;
const CONNECTOR_SPLIT_RE = /[-_.'’‐‑‒–—]+/u;
const CONNECTOR_TOKEN_RE = /[\p{L}\p{N}]+(?:[-_.'’‐‑‒–—]+[\p{L}\p{N}]+)+/gu;
const MAX_CONNECTOR_SPAN = 4;

const CONTACT_DIRECTORY_FIELDS = new Set(['name', 'email', 'phone', 'handle']);
const CATALOG_OPTION_FIELDS = new Set(['id', 'name', 'attributes', 'tags', 'options']);
const BANNED_SERVICE_SUBKEYS = new Set([
  'note', 'notes', 'description', 'desc', 'hint', 'hints', 'recommended', 'default',
  'usual', 'favorite', 'favourite', 'preferred', 'preference', 'preferences',
  'relationship', 'comment', 'comments', 'reason', 'memo', 'memos',
  'summary', 'tip', 'tips', 'warning', 'instruction', 'instructions',
  'personal', 'profile', 'history', 'previous', 'past',
]);

function hasBannedServiceKeyToken(key: string): boolean {
  const splitCamel = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const norm = normalize(splitCamel);
  if (!norm) return false;
  return norm.split(' ').some(tok => BANNED_SERVICE_SUBKEYS.has(tok));
}

function foldUnicode(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(LATIN_FOLD_RE, ch => LATIN_FOLDS[ch] ?? ch);
}

/**
 * Normalize text for leak and grader comparisons: NFKD compatibility + diacritic removal,
 * common Latin letter folding, lowercase, and non-letter/non-digit runs collapsed to single spaces.
 */
export function normalize(text: string): string {
  return foldUnicode(text)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Compact form with all whitespace removed (e.g. '14 c' -> '14c'). */
export function compactForm(normalized: string): string {
  return normalized.replace(/\s+/g, '');
}

/**
 * Compute canonical singular/base variants for an alphabetic token so plurals and possessives
 * match automatically without manual alias enumeration, while avoiding over-stripping -ss/-us/-is.
 */
export function tokenStems(token: string): string[] {
  const stems = new Set<string>([token]);
  if (token.length < 4 || !/^[a-z]+$/.test(token)) return [...stems];

  if (token.endsWith('ies') && token.length >= 5) {
    stems.add(token.slice(0, -3) + 'y');
  }
  if (/(?:ches|shes|xes|zes|sses)$/.test(token) && token.length >= 5) {
    stems.add(token.slice(0, -2));
  }
  if (token.endsWith('ves') && token.length >= 5) {
    stems.add(token.slice(0, -3) + 'f');
    stems.add(token.slice(0, -3) + 'fe');
  }
  if (token.endsWith('oes') && token.length >= 5) {
    stems.add(token.slice(0, -2));
    stems.add(token.slice(0, -1));
  }
  if (token.endsWith('ses') && !token.endsWith('sses') && token.length >= 5) {
    stems.add(token.slice(0, -1));
    stems.add(token.slice(0, -2));
  }
  if (token.endsWith('s') && !/(?:ss|us|is)$/.test(token)) {
    stems.add(token.slice(0, -1));
  }
  return [...stems];
}

function tokensEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  const aStems = tokenStems(a);
  const bStems = new Set(tokenStems(b));
  return aStems.some(s => bStems.has(s));
}

function isDigitsOnly(token: string): boolean {
  return /^\d+$/.test(token);
}

function isShortAlpha(token: string): boolean {
  return /^[a-z]{1,2}$/.test(token);
}

interface IndexedHaystack {
  tokens: string[];
  singleTokens: Set<string>;
}

function indexHaystack(rawText: string): IndexedHaystack {
  const folded = foldUnicode(rawText);
  const normalized = folded.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const tokens = normalized ? normalized.split(' ') : [];
  const singleTokens = new Set<string>(tokens);

  for (const match of folded.matchAll(CONNECTOR_TOKEN_RE)) {
    const parts = match[0].split(CONNECTOR_SPLIT_RE).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      let joined = parts[i]!;
      singleTokens.add(joined);
      const maxEnd = Math.min(parts.length, i + MAX_CONNECTOR_SPAN);
      for (let j = i + 1; j < maxEnd; j++) {
        joined += parts[j]!;
        singleTokens.add(joined);
      }
    }
  }

  for (let i = 0; i + 1 < tokens.length; i++) {
    const left = tokens[i]!;
    const right = tokens[i + 1]!;
    if ((isDigitsOnly(left) && isShortAlpha(right)) || (isShortAlpha(left) && isDigitsOnly(right))) {
      singleTokens.add(left + right);
    }
  }

  return { tokens, singleTokens };
}

function hasTokenSequence(haystackTokens: readonly string[], formTokens: readonly string[]): boolean {
  if (formTokens.length === 0 || haystackTokens.length < formTokens.length) return false;
  for (let i = 0; i <= haystackTokens.length - formTokens.length; i++) {
    let ok = true;
    for (let j = 0; j < formTokens.length; j++) {
      if (!tokensEquivalent(haystackTokens[i + j]!, formTokens[j]!)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function indexedContainsForm(indexed: IndexedHaystack, normalizedForm: string): boolean {
  if (!normalizedForm) return false;
  const formTokens = normalizedForm.split(' ').filter(Boolean);
  if (formTokens.length === 0) return false;

  if (hasTokenSequence(indexed.tokens, formTokens)) return true;

  const compact = compactForm(normalizedForm);
  if (compact.length >= MIN_FORM_LENGTH) {
    if (indexed.singleTokens.has(compact)) return true;
    for (const candidate of indexed.singleTokens) {
      if (tokensEquivalent(candidate, compact)) return true;
    }
  }
  return false;
}

/**
 * True when rawText contains normalizedForm on whole-word boundaries, automatically catching
 * diacritic/accent, plural, hyphen/connector, and alphanumeric-separator variants.
 */
export function containsNormalizedForm(rawText: string, normalizedForm: string): boolean {
  return indexedContainsForm(indexHaystack(rawText), normalize(normalizedForm));
}

function schemaStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' && Number.isFinite(value)) return [String(value)];
  if (Array.isArray(value)) return value.flatMap(schemaStrings);
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, v]) => [key, ...schemaStrings(v)]);
  return [];
}

function fileStem(path: string): string {
  return path.replace(/\.[^./\\]+$/, '');
}

/** Validate that a conversation file path stays strictly inside chats/ as a relative Markdown file. */
export function conversationPathProblem(file: string): string | null {
  if (typeof file !== 'string' || file.trim() === '') {
    return 'conversation file path is empty';
  }
  if (file.includes('\0') || file.includes('\\')) {
    return 'conversation file "' + file + '" contains illegal path characters; paths must use POSIX slashes inside chats/';
  }
  if (file.startsWith('/')) {
    return 'conversation file "' + file + '" is absolute; conversation files must stay inside chats/';
  }
  const segments = file.split('/');
  if (segments[0] !== 'chats' || segments.length < 2) {
    return 'conversation file "' + file + '" lies outside chats/; all conversations must live inside chats/';
  }
  if (segments.some(s => s === '' || s === '.' || s === '..')) {
    return 'conversation file "' + file + '" contains traversal or empty path segments';
  }
  if (!file.toLowerCase().endsWith('.md')) {
    return 'conversation file "' + file + '" must be a .md file inside chats/';
  }
  return null;
}

interface ServiceLeaf {
  path: string;
  text: string;
  allowScope: ServiceStateAllowlistScope | null;
}

function collectStringsAt(
  value: unknown,
  path: string,
  allowScope: ServiceStateAllowlistScope | null,
  out: ServiceLeaf[],
  allowObjectChildren = false,
): void {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push({ path, text: value, allowScope });
    return;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push({ path, text: String(value), allowScope });
    return;
  }
  if (typeof value === 'boolean') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      const itemScope = item && typeof item === 'object' && !Array.isArray(item) ? null : allowScope;
      collectStringsAt(item, path + '[' + idx + ']', itemScope, out, false);
    });
    return;
  }
  if (value && typeof value === 'object') {
    const objectScope = allowObjectChildren ? allowScope : null;
    for (const [key, v] of Object.entries(value)) {
      if (key.trim() !== '') {
        out.push({ path: path + '.' + key, text: key, allowScope: null });
      }
      const childScope = hasBannedServiceKeyToken(key) ? null : objectScope;
      collectStringsAt(v, path + '.' + key, childScope, out, false);
    }
  }
}

function collectServiceStateLeaves(serviceState: ServiceState): ServiceLeaf[] {
  const leaves: ServiceLeaf[] = [];
  const contactCount = Array.isArray(serviceState.contacts) ? serviceState.contacts.length : 0;
  const catalogCategoryCounts = new Map<string, number>();
  if (Array.isArray(serviceState.catalog)) {
    for (const item of serviceState.catalog) {
      if (item && typeof item === 'object' && typeof item.category === 'string' && item.category.trim() !== '') {
        const cat = normalize(item.category);
        catalogCategoryCounts.set(cat, (catalogCategoryCounts.get(cat) ?? 0) + 1);
      }
    }
  }

  for (const [collection, value] of Object.entries(serviceState)) {
    if (collection.trim() !== '') {
      leaves.push({ path: 'serviceState.' + collection, text: collection, allowScope: null });
    }
    if (collection === 'contacts' && Array.isArray(value)) {
      const hasEnoughContacts = contactCount >= MIN_SERVICE_OPTION_POOL_SIZE;
      value.forEach((contact, idx) => {
        if (!contact || typeof contact !== 'object') {
          collectStringsAt(contact, 'serviceState.contacts[' + idx + ']', null, leaves);
          return;
        }
        for (const [field, fieldVal] of Object.entries(contact)) {
          if (field.trim() !== '') {
            leaves.push({ path: 'serviceState.contacts[' + idx + '].' + field, text: field, allowScope: null });
          }
          const allowScope: ServiceStateAllowlistScope | null =
            hasEnoughContacts && CONTACT_DIRECTORY_FIELDS.has(field) ? 'contact-directory' : null;
          collectStringsAt(fieldVal, 'serviceState.contacts[' + idx + '].' + field, allowScope, leaves);
        }
      });
      continue;
    }

    if (collection === 'catalog' && Array.isArray(value)) {
      value.forEach((item, idx) => {
        if (!item || typeof item !== 'object') {
          collectStringsAt(item, 'serviceState.catalog[' + idx + ']', null, leaves);
          return;
        }
        const catKey = typeof (item as ServiceCatalogItem).category === 'string'
          ? normalize((item as ServiceCatalogItem).category)
          : '';
        const hasEnoughOptions = catKey !== '' && (catalogCategoryCounts.get(catKey) ?? 0) >= MIN_SERVICE_OPTION_POOL_SIZE;
        for (const [field, fieldVal] of Object.entries(item)) {
          if (field.trim() !== '') {
            leaves.push({ path: 'serviceState.catalog[' + idx + '].' + field, text: field, allowScope: null });
          }
          const allowScope: ServiceStateAllowlistScope | null =
            hasEnoughOptions && CATALOG_OPTION_FIELDS.has(field) ? 'catalog-option' : null;
          collectStringsAt(
            fieldVal,
            'serviceState.catalog[' + idx + '].' + field,
            allowScope,
            leaves,
            field === 'attributes',
          );
        }
      });
      continue;
    }

    collectStringsAt(value, 'serviceState.' + collection, null, leaves);
  }
  return leaves;
}

export function checkWorld(world: World, options: CheckWorldOptions = {}): WorldCheck {
  const requireServiceState = options.requireServiceState ?? true;
  const problems: string[] = [];
  const forms = new Map<string, string[]>();
  const factAllowlist = new Map<string, Set<ServiceStateAllowlistScope>>();

  for (const fact of world.facts) {
    if (forms.has(fact.id)) problems.push('fact ' + fact.id + ': the id is used twice, so one fact\'s forms would hide the other\'s');
    const normalized = [...new Set([fact.value, ...(fact.aliases ?? [])].map(normalize))];
    for (const form of normalized) {
      if (compactForm(form).length < MIN_FORM_LENGTH) {
        problems.push('fact ' + fact.id + ': form "' + form + '" is shorter than ' + MIN_FORM_LENGTH + ' characters, so it can\'t be checked for leaks');
      }
    }
    const validForms = normalized.filter(form => compactForm(form).length >= MIN_FORM_LENGTH);
    forms.set(fact.id, [...new Set([...(forms.get(fact.id) ?? []), ...validForms])]);

    const existingScopes = factAllowlist.get(fact.id) ?? new Set<ServiceStateAllowlistScope>();
    for (const scope of fact.allowedInServiceState ?? []) existingScopes.add(scope);
    factAllowlist.set(fact.id, existingScopes);

    for (const nm of fact.nearMisses ?? []) {
      const nmForms = [nm.value, ...(nm.aliases ?? [])];
      for (const rawNm of nmForms) {
        const normNm = normalize(rawNm);
        if (compactForm(normNm).length < MIN_FORM_LENGTH) {
          problems.push('fact ' + fact.id + ': near-miss form "' + normNm + '" is shorter than ' + MIN_FORM_LENGTH + ' characters');
          continue;
        }
        if (validForms.some(gf => containsNormalizedForm(rawNm, gf) || containsNormalizedForm(gf, normNm))) {
          problems.push('fact ' + fact.id + ': near-miss "' + rawNm + '" overlaps gold fact form and would make message grading contradictory');
        }
      }
    }
  }

  for (const c of world.conversations) {
    const pathErr = conversationPathProblem(c.file);
    if (pathErr) problems.push(pathErr);
  }

  const places: Array<{ place: LeakPlace; at: string; text: string; allowScope?: ServiceStateAllowlistScope | null }> = [
    ...world.conversations.map(c => ({ place: 'title' as const, at: c.file, text: c.title })),
    ...world.conversations.map(c => ({ place: 'filename' as const, at: c.file, text: fileStem(c.file) })),
    ...world.tasks.map(t => ({ place: 'task' as const, at: t.id, text: t.text })),
    ...world.tools.map(t => ({
      place: 'tool' as const,
      at: t.server + '/' + t.name,
      text: [t.server, t.name, t.description ?? '', ...schemaStrings(t.inputSchema)].join(' \n '),
    })),
  ];

  if (world.serviceState === undefined) {
    if (requireServiceState) {
      problems.push('world has no serviceState, so the task services starting state cannot be leak-checked');
    }
  } else {
    for (const leaf of collectServiceStateLeaves(world.serviceState)) {
      places.push({
        place: 'service_state',
        at: leaf.path,
        text: leaf.text,
        allowScope: leaf.allowScope,
      });
    }
  }

  const leaks: Leak[] = [];
  const seenLeaks = new Set<string>();
  for (const { place, at, text, allowScope } of places) {
    const indexed = indexHaystack(text);
    for (const [fact, factForms] of forms) {
      if (place === 'service_state' && allowScope && factAllowlist.get(fact)?.has(allowScope)) {
        continue;
      }
      for (const form of factForms) {
        if (indexedContainsForm(indexed, form)) {
          const key = fact + '\0' + form + '\0' + place + '\0' + at;
          if (!seenLeaks.has(key)) {
            seenLeaks.add(key);
            leaks.push({ fact, form, place, at });
          }
        }
      }
    }
  }

  const indexedBodies = world.conversations.map(c => indexHaystack(c.body));
  for (const [fact, factForms] of forms) {
    if (!indexedBodies.some(body => factForms.some(form => indexedContainsForm(body, form)))) {
      problems.push('fact ' + fact + ': no conversation body states it, so a task that needs it can\'t be solved');
    }
  }

  const serviceIdsByCollection = new Map<string, Set<string>>();
  if (world.serviceState) {
    for (const [col, val] of Object.entries(world.serviceState)) {
      if (!Array.isArray(val)) continue;
      const seen = new Set<string>();
      for (const rec of val) {
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
        const rawId = (rec as Record<string, unknown>).id;
        if (typeof rawId === 'string' && rawId.trim() !== '') {
          if (seen.has(rawId)) {
            problems.push('serviceState.' + col + ': duplicate record id "' + rawId + '"');
          }
          seen.add(rawId);
        }
      }
      serviceIdsByCollection.set(col, seen);
    }
  }

  const known = new Set(world.facts.map(f => f.id));
  for (const task of world.tasks) {
    if (task.facts.length === 0) problems.push('task ' + task.id + ': needs no gold fact, so it doesn\'t test memory');
    const taskFactSet = new Set(task.facts);
    for (const id of task.facts) if (!known.has(id)) problems.push('task ' + task.id + ': names unknown fact ' + id);
    if (task.goldEndState !== undefined) {
      if (!Array.isArray(task.goldEndState.requiredChanges) || task.goldEndState.requiredChanges.length === 0) {
        problems.push('task ' + task.id + ': goldEndState.requiredChanges must contain at least one required change');
      }
    }
    for (const req of task.goldEndState?.requiredChanges ?? []) {
      if (!Array.isArray(req.rules) || req.rules.length === 0) {
        problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rules must contain at least one field rule');
      }
      let hasPositivePredicate = false;
      for (const rule of req.rules ?? []) {
        if (!rule || typeof rule !== 'object' || typeof rule.field !== 'string' || rule.field.trim() === '') {
          problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule must specify a non-empty string field');
          continue;
        }
        let predicates = 0;
        if (rule.exact !== undefined) {
          predicates += 1;
          if (!['string', 'number', 'boolean'].includes(typeof rule.exact)) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule.exact must be string, number, or boolean');
          }
        }
        if (rule.date !== undefined) {
          predicates += 1;
          if (typeof rule.date !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|T|\s)/.test(rule.date.trim())) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule.date must be YYYY-MM-DD');
          }
        }
        if (rule.oneOf !== undefined) {
          predicates += 1;
          if (!Array.isArray(rule.oneOf) || rule.oneOf.length === 0 || !rule.oneOf.every(v => ['string', 'number', 'boolean'].includes(typeof v))) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule.oneOf must be a non-empty array of primitives');
          }
        }
        if (rule.containsFact !== undefined) {
          predicates += 1;
          if (typeof rule.containsFact !== 'string' || !known.has(rule.containsFact)) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule containsFact names unknown fact ' + String(rule.containsFact));
          } else if (!taskFactSet.has(rule.containsFact)) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule containsFact "' + rule.containsFact + '" is not listed in task.facts');
          }
        }
        if (rule.containsAny !== undefined) {
          predicates += 1;
          if (!Array.isArray(rule.containsAny) || rule.containsAny.length === 0 || !rule.containsAny.every(v => typeof v === 'string' && v.trim() !== '')) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule.containsAny must be a non-empty array of non-empty strings');
          }
        }
        if (rule.notContainsAny !== undefined) {
          predicates += 1;
          if (!Array.isArray(rule.notContainsAny) || rule.notContainsAny.length === 0 || !rule.notContainsAny.every(v => typeof v === 'string' && v.trim() !== '')) {
            problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule.notContainsAny must be a non-empty array of non-empty strings');
          }
        }
        if (
          rule.exact !== undefined ||
          rule.date !== undefined ||
          rule.oneOf !== undefined ||
          rule.containsFact !== undefined ||
          rule.containsAny !== undefined
        ) {
          hasPositivePredicate = true;
        }
        if (predicates === 0) {
          problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rule for field "' + rule.field + '" must specify at least one predicate');
        }
      }
      if ((req.rules ?? []).length > 0 && !hasPositivePredicate) {
        problems.push('task ' + task.id + ' requiredChange ' + req.id + ': rules must include at least one positive predicate');
      }
      if (req.operation !== undefined && req.operation !== 'add' && req.operation !== 'modify') {
        problems.push('task ' + task.id + ' requiredChange ' + req.id + ': invalid operation "' + String(req.operation) + '"');
      }
      if (req.targetId !== undefined) {
        if (req.operation !== 'modify') {
          problems.push('task ' + task.id + ' requiredChange ' + req.id + ': targetId is only valid with operation "modify"');
        } else if (world.serviceState && !serviceIdsByCollection.get(req.collection)?.has(req.targetId)) {
          problems.push('task ' + task.id + ' requiredChange ' + req.id + ': targetId "' + req.targetId + '" not found in serviceState.' + req.collection);
        }
      }
    }
  }
  return { leaks, problems };
}

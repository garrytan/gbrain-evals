/**
 * validate-data — automated referential integrity for committed eval data.
 *
 * The 2026-08-31 audit found dangling wikilinks (every person→company link
 * in synthetic-v1), a silently-overwritten deal page (manifest overcount),
 * and qrels top-1 labels no retriever could hit — all by hand. This gate
 * turns that one-time manual cross-check into a permanent one. Run in CI;
 * exits non-zero on any failure.
 *
 * Checks:
 *   1. synthetic-v1: manifest page count == .md files on disk; every
 *      [[wikilink]] target resolves to an existing page.
 *   2. amara-life-v1: every corpus-manifest item's path exists and its
 *      content_sha256 matches its content under the generator's hash scheme
 *      (per record for container files, per file otherwise); item slugs
 *      unique; every container record has a manifest item. Mismatches fail.
 *   3. qrels: first_relevant_slug ∈ relevant_slugs; query_ids unique.
 *   4. baselines ndjson: every line parses; metadata row_count matches
 *      data rows; no capture row with zero retrieved slugs.
 *   5. gold/*.json: parse; a single-`_example` stub fails (every gold file is
 *      generated since 0.10.1).
 *   6. messy-company-v1: every data file matches its sha256 in MANIFEST.json
 *      and no data file is missing from it (the dataset is frozen).
 *   7. skillopt-method-v1 and -v2: the same for the SkillOpt method task sets,
 *      criteria texts and seed skills (eval/generators/skillopt-method/gen.ts).
 *
 * Usage: bun eval/runner/validate-data.ts [--quiet]
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { canonicalJson, renderCalendarIcs } from '../generators/amara-life-gen.ts';
import { buildSkeleton } from '../generators/amara-life.ts';
import { checkManifest } from '../generators/messy-company/manifest.ts';
import { checkManifest as checkSkilloptMethodManifest } from '../generators/skillopt-method/gen.ts';
import { DEFAULT_DATASET_PATH as NEGATION_PAIRS_DATASET_PATH, DatasetValidationError, loadNegationPairsDataset } from '../benchmarks/negation-pairs/loader.ts';
import { DEFAULT_DATASET_PATH as IDF_VETO_DATASET_PATH, IdfVetoDatasetValidationError, loadIdfVetoDataset } from '../benchmarks/idf-veto-dedup/loader.ts';
import { DEFAULT_DATASET_PATH as SESSION_START_DATASET_PATH, SessionStartDatasetValidationError, loadSessionStartDataset } from '../benchmarks/session-start-memory/loader.ts';
import { DEFAULT_DATASET_PATH as FIXED_CARD_DATASET_PATH, FixedCardDatasetValidationError, loadFixedCardDataset } from '../benchmarks/fixed-card-synthesize/loader.ts';
import { DEFAULT_FIXTURE_DIR as HARNESS_LOADING_FIXTURE_DIR, FixtureValidationError as HarnessLoadingFixtureValidationError, loadFixture as loadHarnessLoadingFixture } from './harness-loading-registry.ts';
import { STAGE0B_FIXTURE_DIR as HARNESS_LOADING_V2_FIXTURE_DIR } from './harness-loading-v2.ts';
import { DEFAULT_DATASET_PATH as DIRECTNESS_CORRECTNESS_DATASET_PATH, DirectnessPackValidationError, loadDirectnessCorrectnessPack } from '../suites/directness-correctness/loader.ts';
import { DEFAULT_CONTRACT_CASES_PATH as VOICE_HINT_CONTRACT_CASES_PATH, VoiceHintFixtureError, loadAllContractFixtures as loadVoiceHintContractFixtures } from '../suites/voice-hint-blind/fixtures.ts';
import { RAW_AUDIO_FILE_PATTERN as VOICE_HINT_RAW_AUDIO_PATTERN } from '../suites/voice-hint-blind/contract.ts';
import { runVoiceHintBlindSelftest } from '../suites/voice-hint-blind/selftest.ts';
import { VOICE_HINT_UNSEEN_PACK_SCHEMA, VOICE_HINT_UNSEEN_SEAL_SCHEMA } from '../suites/voice-hint-blind/types.ts';

const sha256Hex = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

const REPO_ROOT = join(import.meta.dir, '../..');

export interface CheckResult {
  check: string;
  failures: string[];
  warnings: string[];
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// ─── 1. synthetic-v1 ────────────────────────────────────────────────

export function checkSyntheticV1(corpusDir = join(REPO_ROOT, 'eval/data/synthetic-v1')): CheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const mdFiles = walk(corpusDir).filter(f => f.endsWith('.md'));
  const slugs = new Set(mdFiles.map(f => relative(corpusDir, f).replace(/\.md$/, '')));

  const manifestPath = join(corpusDir, '_manifest.json');
  if (!existsSync(manifestPath)) {
    failures.push('_manifest.json missing');
  } else {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { pages?: number };
    if (manifest.pages !== mdFiles.length) {
      failures.push(`manifest says pages=${manifest.pages} but ${mdFiles.length} .md files exist on disk`);
    }
  }

  for (const f of mdFiles) {
    const body = readFileSync(f, 'utf8');
    for (const m of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const target = m[1].split('|')[0].trim();
      if (!slugs.has(target)) {
        failures.push(`${relative(corpusDir, f)}: dangling wikilink [[${target}]]`);
      }
    }
  }
  return { check: 'synthetic-v1', failures, warnings };
}

// ─── 2. amara-life-v1 ───────────────────────────────────────────────

export function checkAmaraLife(corpusDir = join(REPO_ROOT, 'eval/data/amara-life-v1')): CheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const manifestPath = join(corpusDir, 'corpus-manifest.json');
  if (!existsSync(manifestPath)) {
    return { check: 'amara-life-v1', failures: ['corpus-manifest.json missing'], warnings };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    items?: Array<{ slug: string; path: string; content_sha256?: string }>;
  };
  const items = manifest.items ?? [];
  const seenSlugs = new Set<string>();
  // Container files hold many items, so an item hash covers its own record,
  // never the whole file (the scheme amara-life-gen.ts writes):
  //   *.jsonl       sha256(canonicalJson(parsed line)), matched by the line's slug
  //   calendar.ics  sha256(canonicalJson(skeleton event)); the file itself must
  //                 equal the rendering of the rebuilt skeleton calendar
  //   anything else sha256(file bytes)
  const recordHashes = new Map<string, Map<string, string>>();
  const containerHashes = (path: string): Map<string, string> => {
    let hashes = recordHashes.get(path);
    if (hashes) return hashes;
    hashes = new Map();
    const full = join(corpusDir, path);
    if (path.endsWith('.jsonl')) {
      for (const line of readFileSync(full, 'utf8').split('\n').filter(Boolean)) {
        const record = JSON.parse(line) as { slug?: string };
        if (typeof record.slug !== 'string') { failures.push(`${path}: line without a slug`); continue; }
        if (hashes.has(record.slug)) failures.push(`${path}: duplicate record slug ${record.slug}`);
        hashes.set(record.slug, sha256Hex(canonicalJson(record)));
      }
    } else if (path === 'calendar.ics') {
      const events = buildSkeleton().calendar;
      if (readFileSync(full, 'utf8') !== renderCalendarIcs(events)) failures.push('calendar.ics: bytes differ from the rendering of the seeded skeleton calendar');
      for (const e of events) hashes.set(e.slug, sha256Hex(canonicalJson(e)));
    }
    recordHashes.set(path, hashes);
    return hashes;
  };
  const itemsByPath = new Map<string, Set<string>>();
  for (const item of items) {
    if (seenSlugs.has(item.slug)) failures.push(`duplicate manifest slug: ${item.slug}`);
    seenSlugs.add(item.slug);
    const p = join(corpusDir, item.path);
    if (!existsSync(p)) {
      failures.push(`manifest item ${item.slug}: path ${item.path} does not exist`);
      continue;
    }
    if (!item.content_sha256) {
      failures.push(`manifest item ${item.slug}: no content_sha256`);
      continue;
    }
    const container = item.path.endsWith('.jsonl') || item.path === 'calendar.ics';
    const actual = container ? containerHashes(item.path).get(item.slug) : sha256Hex(readFileSync(p));
    if (actual === undefined) failures.push(`manifest item ${item.slug}: no record with this slug in ${item.path}`);
    else if (actual !== item.content_sha256) failures.push(`manifest item ${item.slug}: content_sha256 does not match its ${container ? 'record' : 'file'} in ${item.path}`);
    if (container) {
      const set = itemsByPath.get(item.path) ?? new Set<string>();
      set.add(item.slug);
      itemsByPath.set(item.path, set);
    }
  }
  for (const [path, hashes] of recordHashes) {
    for (const slug of hashes.keys()) if (!itemsByPath.get(path)?.has(slug)) failures.push(`${path}: record ${slug} has no manifest item`);
  }
  return { check: 'amara-life-v1', failures, warnings };
}

// ─── 3. qrels ───────────────────────────────────────────────────────

export function checkQrels(path = join(REPO_ROOT, 'qrels/v0.41-launch.qrels.json')): CheckResult {
  const failures: string[] = [];
  const qrels = JSON.parse(readFileSync(path, 'utf8')) as {
    queries: Array<{ query_id: string; query: string; relevant_slugs: string[]; first_relevant_slug: string }>;
  };
  const ids = new Set<string>();
  for (const q of qrels.queries) {
    if (ids.has(q.query_id)) failures.push(`duplicate query_id ${q.query_id}`);
    ids.add(q.query_id);
    if (!q.relevant_slugs.includes(q.first_relevant_slug)) {
      failures.push(`${q.query_id}: first_relevant_slug ${q.first_relevant_slug} not in relevant_slugs`);
    }
    if (q.relevant_slugs.length === 0) failures.push(`${q.query_id}: empty relevant_slugs`);
  }
  return { check: 'qrels', failures, warnings: [] };
}

// ─── 4. baseline ndjson ─────────────────────────────────────────────

export function checkBaseline(path = join(REPO_ROOT, 'baselines/v0.41-launch.baseline.ndjson')): CheckResult {
  const failures: string[] = [];
  const lines = readFileSync(path, 'utf8').split('\n').filter(l => l.trim().length > 0);
  let meta: { row_count?: number } | null = null;
  let dataRows = 0;
  for (let i = 0; i < lines.length; i++) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      failures.push(`line ${i + 1}: not valid JSON`);
      continue;
    }
    if (row._kind === 'baseline_metadata') {
      meta = row as { row_count?: number };
    } else {
      dataRows++;
      const slugs = row.retrieved_slugs as unknown[];
      if (!Array.isArray(slugs) || slugs.length === 0) {
        failures.push(`line ${i + 1}: capture row with zero retrieved_slugs (query ${JSON.stringify(row.query)})`);
      }
    }
  }
  if (!meta) failures.push('no baseline_metadata row');
  else if (meta.row_count !== dataRows) failures.push(`metadata row_count=${meta.row_count} but ${dataRows} data rows present`);
  return { check: 'baseline', failures, warnings: [] };
}

// ─── 5b. multimodal fixtures — committed AND git-tracked ────────────

/**
 * The cat11 fixtures are hermetic and sha256-pinned; every file a
 * fixtures.json references must exist AND be tracked by git. The
 * tracked-check exists because a legacy .gitignore rule once kept these
 * files out of git while local runs passed against the untracked copies —
 * CI\'s fresh clone had none and cat11 failed with ENOENT (the
 * works-on-my-machine class this gate now catches before push).
 */
export function checkMultimodalFixtures(root = join(REPO_ROOT, 'eval/data/multimodal')): CheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(root)) return { check: 'multimodal-fixtures', failures: ['eval/data/multimodal missing'], warnings };
  let tracked: Set<string> | null = null;
  try {
    const { execSync } = require('child_process') as typeof import('child_process');
    const out = execSync('git ls-files eval/data/multimodal', { cwd: REPO_ROOT, encoding: 'utf8' });
    tracked = new Set(out.split('\n').filter(Boolean));
  } catch {
    warnings.push('git unavailable — tracked-in-git check skipped');
  }
  for (const modality of readdirSync(root).sort()) {
    const dir = join(root, modality);
    if (!statSync(dir).isDirectory()) continue;
    const manifestPath = join(dir, 'fixtures.json');
    if (!existsSync(manifestPath)) continue; // modality without a manifest is an honest skip (audio)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      fixtures?: Array<{ source?: string; canonical?: string; sha256?: string }>;
    };
    const referenced = [relative(REPO_ROOT, manifestPath)];
    for (const f of manifest.fixtures ?? []) {
      for (const rel of [f.source, f.canonical]) {
        if (!rel) continue;
        const p = join(dir, rel);
        referenced.push(relative(REPO_ROOT, p));
        if (!existsSync(p)) failures.push(`${modality}/${rel}: referenced by fixtures.json but missing on disk`);
      }
    }
    if (tracked) {
      for (const rel of referenced) {
        if (!tracked.has(rel)) failures.push(`${rel}: exists locally but is NOT tracked by git — a fresh clone (CI) will not have it`);
      }
    }
  }
  return { check: 'multimodal-fixtures', failures, warnings };
}

// ─── 5. gold stubs ──────────────────────────────────────────────────

export function checkGold(goldDir = join(REPO_ROOT, 'eval/data/gold')): CheckResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const f of readdirSync(goldDir).sort().filter(f => f.endsWith('.json'))) {
    const p = join(goldDir, f);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      failures.push(`${f}: not valid JSON`);
      continue;
    }
    if (JSON.stringify(parsed).includes('"_example"')) failures.push(`${f}: template stub with an \`_example\` row; gold files must be generated`);
  }
  return { check: 'gold', failures, warnings };
}

// ─── 6. messy-company-v1 ────────────────────────────────────────────

export function checkMessyCompany(root = join(REPO_ROOT, 'eval/data/messy-company-v1')): CheckResult {
  return { check: 'messy-company-v1', failures: checkManifest(root), warnings: [] };
}

// ─── 7. skillopt-method-v1 and -v2 ──────────────────────────────────

export function checkSkilloptMethod(version: 'v1' | 'v2' | 'v3', root = join(REPO_ROOT, `eval/data/skillopt-method-${version}`)): CheckResult {
  return { check: `skillopt-method-${version}`, failures: checkSkilloptMethodManifest(root, version), warnings: [] };
}

// ─── 8. negation-pairs ──────────────────────────────────────────────

export function checkNegationPairs(path = NEGATION_PAIRS_DATASET_PATH): CheckResult {
  try {
    loadNegationPairsDataset(path);
    return { check: 'negation-pairs', failures: [], warnings: [] };
  } catch (err) {
    const failures = err instanceof DatasetValidationError
      ? [...err.problems]
      : [err instanceof Error ? err.message : String(err)];
    return { check: 'negation-pairs', failures, warnings: [] };
  }
}

// ─── 9. idf-veto-dedup ──────────────────────────────────────────────

export function checkIdfVetoDedup(path = IDF_VETO_DATASET_PATH): CheckResult {
  try {
    loadIdfVetoDataset(path);
    return { check: 'idf-veto-dedup', failures: [], warnings: [] };
  } catch (err) {
    const failures = err instanceof IdfVetoDatasetValidationError
      ? [...err.problems]
      : [err instanceof Error ? err.message : String(err)];
    return { check: 'idf-veto-dedup', failures, warnings: [] };
  }
}

// ─── 10. session-start-memory ───────────────────────────────────────

export function checkSessionStartMemory(path = SESSION_START_DATASET_PATH): CheckResult {
  try {
    loadSessionStartDataset(path);
    return { check: 'session-start-memory', failures: [], warnings: [] };
  } catch (err) {
    const failures = err instanceof SessionStartDatasetValidationError
      ? [...err.problems]
      : [err instanceof Error ? err.message : String(err)];
    return { check: 'session-start-memory', failures, warnings: [] };
  }
}

// ─── 11. fixed-card-synthesize ──────────────────────────────────────

export function checkFixedCardSynthesize(path = FIXED_CARD_DATASET_PATH): CheckResult {
  try {
    loadFixedCardDataset(path, { verifyCommittedHash: true });
    return { check: 'fixed-card-synthesize', failures: [], warnings: [] };
  } catch (err) {
    const failures = err instanceof FixedCardDatasetValidationError
      ? [...err.problems]
      : [err instanceof Error ? err.message : String(err)];
    return { check: 'fixed-card-synthesize', failures, warnings: [] };
  }
}

// ─── 12. harness-loading-registry-v1 ───────────────────────────────

export function checkHarnessLoadingRegistry(dir = join(REPO_ROOT, HARNESS_LOADING_FIXTURE_DIR)): CheckResult {
  try {
    loadHarnessLoadingFixture(dir);
    return { check: 'harness-loading-registry-v1', failures: [], warnings: [] };
  } catch (err) {
    const msg = err instanceof HarnessLoadingFixtureValidationError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return { check: 'harness-loading-registry-v1', failures: [msg], warnings: [] };
  }
}

// ─── 13. harness-loading-registry-v2 ───────────────────────────────

export function checkHarnessLoadingRegistryV2(dir = join(REPO_ROOT, HARNESS_LOADING_V2_FIXTURE_DIR)): CheckResult {
  try {
    loadHarnessLoadingFixture(dir);
    return { check: 'harness-loading-registry-v2', failures: [], warnings: [] };
  } catch (err) {
    const msg = err instanceof HarnessLoadingFixtureValidationError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return { check: 'harness-loading-registry-v2', failures: [msg], warnings: [] };
  }
}

// ─── CLI ────────────────────────────────────────────────────────────

// ─── 14. directness-correctness ─────────────────────────────────────

export function checkDirectnessCorrectness(path = DIRECTNESS_CORRECTNESS_DATASET_PATH): CheckResult {
  const failures: string[] = [];
  try {
    loadDirectnessCorrectnessPack(path, {
      enforceBuiltinCounts: true,
      verifyCommittedHash: true,
      verifyGoldAnswers: true,
    });
  } catch (err) {
    if (err instanceof DirectnessPackValidationError) {
      failures.push(...err.problems);
    } else {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  const suiteDir = join(REPO_ROOT, 'eval/suites/directness-correctness');
  if (existsSync(suiteDir)) {
    const scanDir = (dir: string, relPrefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          scanDir(full, rel);
          continue;
        }
        if (!entry.name.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>;
          if (parsed?.visibility === 'private-opt-in') {
            failures.push(`private-opt-in pack committed under eval/suites/directness-correctness/${rel}`);
          }
        } catch (err) {
          failures.push(`invalid or unreadable JSON file under eval/suites/directness-correctness/${rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    scanDir(suiteDir, '');
  }
  return { check: 'directness-correctness', failures, warnings: [] };
}

// ─── 15. voice-hint-blind ───────────────────────────────────────────

function containsPrivateUnseenPack(root: unknown): boolean {
  const stack: unknown[] = [root];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const curr = stack.pop();
    if (!curr || typeof curr !== 'object' || seen.has(curr)) continue;
    seen.add(curr);
    if (Array.isArray(curr)) {
      for (const item of curr) stack.push(item);
      continue;
    }
    const rec = curr as Record<string, unknown>;
    if (rec.schema === VOICE_HINT_UNSEEN_PACK_SCHEMA) return true;
    const isExemptSeal =
      rec.schema === VOICE_HINT_UNSEEN_SEAL_SCHEMA &&
      rec.visibility === 'private-custody-only' &&
      !('cases' in rec);
    const isExemptDirectnessScorecard =
      rec.schema === 'gbrain-evals/directness-correctness-scorecard/v1' &&
      rec.visibility === 'private-opt-in' &&
      rec.redacted === true &&
      !('corpus' in rec) &&
      !('questions' in rec);
    if (
      !isExemptSeal &&
      !isExemptDirectnessScorecard &&
      (rec.visibility === 'private-custody-only' || rec.visibility === 'private-opt-in')
    ) {
      return true;
    }
    for (const v of Object.values(rec)) stack.push(v);
  }
  return false;
}

export function checkVoiceHintBlind(
  contractPath = VOICE_HINT_CONTRACT_CASES_PATH,
  suiteDir = join(REPO_ROOT, 'eval/suites/voice-hint-blind'),
  extraDirs?: readonly string[],
): CheckResult {
  const failures: string[] = [];
  try {
    loadVoiceHintContractFixtures(contractPath);
  } catch (err) {
    if (err instanceof VoiceHintFixtureError) {
      failures.push(...err.problems);
    } else {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  const hasPackMarker = (raw: string) =>
    raw.includes('private-custody-only') ||
    raw.includes('private-opt-in') ||
    raw.includes(VOICE_HINT_UNSEEN_PACK_SCHEMA);

  const scanForDisallowedPack = (
    rootDir: string,
    labelPrefix: string,
    strictSuite: boolean,
  ): void => {
    if (!existsSync(rootDir)) return;
    const scanDir = (dir: string, relPrefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          if (strictSuite) failures.push(`symlink forbidden under ${labelPrefix}/${rel}`);
          continue;
        }
        if (entry.isDirectory()) {
          scanDir(full, rel);
          continue;
        }
        if (strictSuite && VOICE_HINT_RAW_AUDIO_PATTERN.test(entry.name)) {
          failures.push(`raw audio file committed under ${labelPrefix}/${rel}`);
        }
        const lowerName = entry.name.toLowerCase();
        if (!lowerName.endsWith('.json') && !lowerName.endsWith('.jsonl') && !lowerName.endsWith('.ndjson')) continue;
        let raw: string;
        try {
          raw = readFileSync(full, 'utf8');
        } catch (err) {
          if (strictSuite) {
            failures.push(`invalid or unreadable JSON/JSONL file under ${labelPrefix}/${rel}: ${err instanceof Error ? err.message : String(err)}`);
          }
          continue;
        }
        const markerHit = hasPackMarker(raw);
        if (!strictSuite && !markerHit) continue;
        if (lowerName.endsWith('.json')) {
          try {
            if (containsPrivateUnseenPack(JSON.parse(raw))) {
              failures.push(`private unseen pack committed under ${labelPrefix}/${rel}`);
            }
          } catch (err) {
            if (strictSuite || markerHit) {
              failures.push(`invalid or unreadable JSON file under ${labelPrefix}/${rel}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        } else {
          for (const line of raw.split('\n').map(l => l.trim()).filter(Boolean)) {
            try {
              if (containsPrivateUnseenPack(JSON.parse(line))) {
                failures.push(`private unseen pack committed under ${labelPrefix}/${rel}`);
                break;
              }
            } catch (err) {
              if (strictSuite || hasPackMarker(line)) {
                failures.push(`invalid or unreadable JSONL file under ${labelPrefix}/${rel}: ${err instanceof Error ? err.message : String(err)}`);
                break;
              }
            }
          }
        }
      }
    };
    scanDir(rootDir, '');
  };

  scanForDisallowedPack(suiteDir, 'eval/suites/voice-hint-blind', true);
  const dirsToScan =
    extraDirs ??
    (suiteDir === join(REPO_ROOT, 'eval/suites/voice-hint-blind')
      ? [join(REPO_ROOT, 'eval/data'), join(REPO_ROOT, 'eval/results'), join(REPO_ROOT, 'docs/benchmarks')]
      : []);
  for (const extraDir of dirsToScan) {
    const label = relative(REPO_ROOT, extraDir) || extraDir;
    scanForDisallowedPack(extraDir, label, false);
  }

  try {
    const selftest = runVoiceHintBlindSelftest();
    if (!selftest.ok) {
      for (const c of selftest.checks.filter(x => !x.passed)) {
        failures.push(`selftest failed [${c.id}]: ${c.detail}`);
      }
    }
  } catch (err) {
    failures.push(`selftest threw error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { check: 'voice-hint-blind', failures, warnings: [] };
}

export function runAllChecks(): CheckResult[] {
  return [checkSyntheticV1(), checkAmaraLife(), checkQrels(), checkBaseline(), checkMultimodalFixtures(), checkGold(), checkMessyCompany(), checkSkilloptMethod('v1'), checkSkilloptMethod('v2'), checkSkilloptMethod('v3'), checkNegationPairs(), checkIdfVetoDedup(), checkSessionStartMemory(), checkFixedCardSynthesize(), checkHarnessLoadingRegistry(), checkHarnessLoadingRegistryV2(), checkDirectnessCorrectness(), checkVoiceHintBlind()];
}

if (import.meta.main) {
  const quiet = process.argv.includes('--quiet');
  const results = runAllChecks();
  let failed = 0;
  for (const r of results) {
    const status = r.failures.length === 0 ? 'ok' : 'FAIL';
    if (!quiet || r.failures.length > 0) {
      console.log(`[validate-data] ${r.check}: ${status}` +
        (r.failures.length ? ` (${r.failures.length} failures)` : '') +
        (r.warnings.length ? ` (${r.warnings.length} warnings)` : ''));
      for (const f of r.failures) console.log(`  ✗ ${f}`);
      if (!quiet) for (const w of r.warnings) console.log(`  ⚠ ${w}`);
    }
    failed += r.failures.length;
  }
  if (failed > 0) {
    console.error(`[validate-data] ${failed} failure(s) — committed data is inconsistent.`);
    process.exit(1);
  }
  console.log('[validate-data] all referential-integrity checks passed.');
}

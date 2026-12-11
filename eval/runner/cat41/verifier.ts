/**
 * Cat 41 — Harbor-compatible `separate` artifact-only verifier manifest.
 *
 * Node built-ins only (imported by both in-container.ts and host scorer).
 * Enforces the separate verifier boundary:
 *   1. Zero test/oracle/scorer code is mounted in the agent container.
 *   2. Only the declared read-only deliverable allowlist is transferred out and
 *      hashed into `verifier-manifest.json`:
 *        - transcript.jsonl
 *        - gbrain-calls.jsonl
 *        - provider-requests.jsonl
 *        - fs-probes.json
 *   3. Host `score` verifies manifest invariants and SHA-256 digests before
 *      performing $0 offline regrading strictly from those deliverables.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';
import {
  VERIFIER_DELIVERABLE_ALLOWLIST,
  type ContainerEnvironmentStamp,
  type ContainerResult,
  type ProviderRequest,
  type SessionRecord,
  type WrapperCall,
} from './types.ts';

export const VERIFIER_MANIFEST_FILENAME = 'verifier-manifest.json';

export const VERIFIER_FORBIDDEN_PATHS: readonly string[] = [
  'tests/',
  'test/',
  'oracle/',
  'solution/',
  'classify.ts',
  'reward.ts',
  'selftest.ts',
  'eval/runner/cat41/classify.ts',
  'eval/runner/cat41/reward.ts',
  'eval/runner/cat41/selftest.ts',
];

export interface DeliverableEntry {
  path: string;
  sha256: string;
  bytes: number;
  required: boolean;
}

export const MASKED_VERIFIER_PATHS: readonly string[] = [
  '/opt/runner/cat41/classify.ts',
  '/opt/runner/cat41/reward.ts',
  '/opt/runner/cat41/selftest.ts',
];

export const VERIFIER_BOUNDARY_NOTE =
  'Unit tests (test/) are unmounted and host-only scorer modules (classify.ts, reward.ts, selftest.ts) are masked to /dev/null:ro; in-container.ts + scenarios.ts run as root for setup/probe orchestration while host scoring reads strictly from the verified allowlist deliverables.';

export interface VerifierManifest {
  schema_version: 1;
  verifier_mode: 'separate';
  network_disabled: true;
  test_code_mounted_in_agent_container: false;
  scorer_code_mounted_in_agent_container: false;
  masked_verifier_paths: readonly string[];
  in_container_driver_note: string;
  deliverable_allowlist: readonly string[];
  deliverables: DeliverableEntry[];
  forbidden_paths: readonly string[];
  environment?: ContainerEnvironmentStamp;
  created_utc: string;
}

export interface TranscriptDeliverableLine {
  session: SessionRecord;
  raw: string;
}

export interface FsProbesDeliverable {
  schema_version: 1;
  version: string;
  scenario: string;
  harness: ContainerResult['harness'];
  model: string;
  repeat: number;
  started_at: string;
  setup: Record<string, unknown>;
  setup_error?: string;
  probe: ContainerResult['probe'];
  harness_versions: Record<string, string>;
  hook_captures?: ContainerResult['hook_captures'];
  crash?: string;
  environment?: ContainerEnvironmentStamp;
}

export class VerifierManifestError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[] = []) {
    super(message);
    this.name = 'VerifierManifestError';
    this.errors = errors;
  }
}

function sha256File(filePath: string): { sha256: string; bytes: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
  };
}

function isSafeRelativeDeliverable(rootDir: string, relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\\')) return false;
  const normPath = normalize(relPath);
  if (normPath.startsWith('..') || normPath === '.') return false;
  const resolved = resolve(rootDir, normPath);
  const rel = relative(resolve(rootDir), resolved);
  return rel === normPath && !rel.startsWith('..') && !isAbsolute(rel);
}

function matchesForbiddenPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return VERIFIER_FORBIDDEN_PATHS.some(f => {
    const fl = f.toLowerCase();
    return fl.endsWith('/') ? lower.startsWith(fl) || lower.includes(`/${fl}`) : lower === fl || lower.endsWith(`/${fl}`);
  });
}

function writeJsonl(filePath: string, rows: readonly unknown[]): void {
  const content = rows.length === 0 ? '' : rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(filePath, content, 'utf8');
}

function readJsonl<T>(filePath: string): T[] {
  const raw = readFileSync(filePath, 'utf8');
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as T);
  }
  return out;
}

/**
 * Materialize the read-only deliverable allowlist and write `verifier-manifest.json`.
 * Safe to call inside the container at exit or in keyless tests/selftests.
 */
export function writeSeparateDeliverables(
  outDir: string,
  result: ContainerResult,
  transcripts: readonly string[],
  environment?: ContainerEnvironmentStamp,
): VerifierManifest {
  mkdirSync(outDir, { recursive: true });
  const envStamp = environment ?? result.environment;

  // 1. transcript.jsonl (one self-contained line per session: record + raw stream-json/jsonl text)
  const transcriptLines: TranscriptDeliverableLine[] = result.sessions.map((session, i) => ({
    session,
    raw: transcripts[i] ?? '',
  }));
  writeJsonl(join(outDir, 'transcript.jsonl'), transcriptLines);

  // 2. gbrain-calls.jsonl
  writeJsonl(join(outDir, 'gbrain-calls.jsonl'), result.wrapper_calls);

  // 3. provider-requests.jsonl
  writeJsonl(join(outDir, 'provider-requests.jsonl'), result.provider_requests);

  // 4. fs-probes.json
  const fsProbes: FsProbesDeliverable = {
    schema_version: 1,
    version: result.version,
    scenario: result.scenario,
    harness: result.harness,
    model: result.model,
    repeat: result.repeat,
    started_at: result.started_at,
    setup: result.setup,
    ...(result.setup_error !== undefined ? { setup_error: result.setup_error } : {}),
    probe: result.probe,
    harness_versions: result.harness_versions,
    ...(result.hook_captures !== undefined ? { hook_captures: result.hook_captures } : {}),
    ...(result.crash !== undefined ? { crash: result.crash } : {}),
    ...(envStamp ? { environment: envStamp } : {}),
  };
  writeFileSync(join(outDir, 'fs-probes.json'), JSON.stringify(fsProbes, null, 2) + '\n', 'utf8');

  const deliverables: DeliverableEntry[] = VERIFIER_DELIVERABLE_ALLOWLIST.map(relPath => {
    const { sha256, bytes } = sha256File(join(outDir, relPath));
    return { path: relPath, sha256, bytes, required: true };
  });

  const manifest: VerifierManifest = {
    schema_version: 1,
    verifier_mode: 'separate',
    network_disabled: true,
    test_code_mounted_in_agent_container: false,
    scorer_code_mounted_in_agent_container: false,
    masked_verifier_paths: [...MASKED_VERIFIER_PATHS],
    in_container_driver_note: VERIFIER_BOUNDARY_NOTE,
    deliverable_allowlist: [...VERIFIER_DELIVERABLE_ALLOWLIST],
    deliverables,
    forbidden_paths: [...VERIFIER_FORBIDDEN_PATHS],
    ...(envStamp ? { environment: envStamp } : {}),
    created_utc: new Date().toISOString(),
  };

  writeFileSync(join(outDir, VERIFIER_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

export interface ManifestVerificationResult {
  ok: boolean;
  manifest?: VerifierManifest;
  errors: string[];
}

/**
 * Validate `verifier-manifest.json` fail-closed: separate mode, network_disabled,
 * zero test/oracle code in agent container, exact allowlist membership, no path
 * escape, and byte-exact SHA-256 + length parity for every deliverable.
 */
export function verifyArtifactManifest(runDir: string): ManifestVerificationResult {
  const root = resolve(runDir);
  const manifestPath = join(root, VERIFIER_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`missing ${VERIFIER_MANIFEST_FILENAME} in ${root}`] };
  }

  let manifest: VerifierManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as VerifierManifest;
  } catch (e) {
    return { ok: false, errors: [`malformed ${VERIFIER_MANIFEST_FILENAME}: ${(e as Error).message}`] };
  }

  const errors: string[] = [];
  if (manifest.schema_version !== 1) errors.push(`unsupported manifest schema_version: ${String(manifest.schema_version)}`);
  if (manifest.verifier_mode !== 'separate') errors.push(`verifier_mode must be 'separate', got ${String(manifest.verifier_mode)}`);
  if (manifest.network_disabled !== true) errors.push('verifier manifest must declare network_disabled=true');
  if (manifest.test_code_mounted_in_agent_container !== false) {
    errors.push('verifier manifest must declare test_code_mounted_in_agent_container=false');
  }
  if (manifest.scorer_code_mounted_in_agent_container !== false) {
    errors.push('verifier manifest must declare scorer_code_mounted_in_agent_container=false');
  }
  if (!Array.isArray(manifest.deliverables) || manifest.deliverables.length === 0) {
    errors.push('verifier manifest must list non-empty deliverables');
    return { ok: false, manifest, errors };
  }

  const allowSet = new Set<string>(VERIFIER_DELIVERABLE_ALLOWLIST);
  const seen = new Set<string>();

  for (const entry of manifest.deliverables) {
    if (!isSafeRelativeDeliverable(root, entry.path)) {
      errors.push(`unsafe deliverable path: ${entry.path}`);
      continue;
    }
    if (matchesForbiddenPath(entry.path)) {
      errors.push(`forbidden test/oracle path in deliverables: ${entry.path}`);
      continue;
    }
    if (!allowSet.has(entry.path)) {
      errors.push(`deliverable path outside allowlist: ${entry.path}`);
      continue;
    }
    if (seen.has(entry.path)) {
      errors.push(`duplicate deliverable entry: ${entry.path}`);
      continue;
    }
    seen.add(entry.path);

    const fullPath = join(root, entry.path);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      errors.push(`missing deliverable file: ${entry.path}`);
      continue;
    }
    const actual = sha256File(fullPath);
    if (actual.sha256 !== entry.sha256) {
      errors.push(`sha256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actual.sha256}`);
    }
    if (actual.bytes !== entry.bytes) {
      errors.push(`byte size mismatch for ${entry.path}: expected ${entry.bytes}, got ${actual.bytes}`);
    }
  }

  for (const req of VERIFIER_DELIVERABLE_ALLOWLIST) {
    if (!seen.has(req)) {
      errors.push(`required allowlist deliverable missing from manifest: ${req}`);
    }
  }

  return { ok: errors.length === 0, manifest, errors };
}

/**
 * Load a Cat 41 run STRICTLY from verified allowlist artifacts (`verifier-manifest.json`).
 * Refuses tampered, missing, or non-allowlisted files with VerifierManifestError.
 */
export function loadFromVerifiedArtifacts(runDir: string): {
  result: ContainerResult;
  transcripts: string[];
  manifest: VerifierManifest;
} {
  const check = verifyArtifactManifest(runDir);
  if (!check.ok || !check.manifest) {
    throw new VerifierManifestError(
      `cat41 verifier manifest rejected ${runDir}: ${check.errors.join('; ')}`,
      check.errors,
    );
  }

  const root = resolve(runDir);
  const transcriptLines = readJsonl<TranscriptDeliverableLine>(join(root, 'transcript.jsonl'));
  const wrapperCalls = readJsonl<WrapperCall>(join(root, 'gbrain-calls.jsonl'));
  const providerRequests = readJsonl<ProviderRequest>(join(root, 'provider-requests.jsonl'));
  const fsProbes = JSON.parse(readFileSync(join(root, 'fs-probes.json'), 'utf8')) as FsProbesDeliverable;

  const result: ContainerResult = {
    version: fsProbes.version,
    scenario: fsProbes.scenario,
    harness: fsProbes.harness,
    model: fsProbes.model,
    repeat: fsProbes.repeat,
    started_at: fsProbes.started_at,
    setup: fsProbes.setup,
    ...(fsProbes.setup_error !== undefined ? { setup_error: fsProbes.setup_error } : {}),
    sessions: transcriptLines.map(l => l.session),
    wrapper_calls: wrapperCalls,
    provider_requests: providerRequests,
    probe: fsProbes.probe,
    harness_versions: fsProbes.harness_versions,
    ...(fsProbes.hook_captures !== undefined ? { hook_captures: fsProbes.hook_captures } : {}),
    ...(fsProbes.crash !== undefined ? { crash: fsProbes.crash } : {}),
    ...(fsProbes.environment ?? check.manifest.environment ? { environment: fsProbes.environment ?? check.manifest.environment } : {}),
  };

  return {
    result,
    transcripts: transcriptLines.map(l => l.raw),
    manifest: check.manifest,
  };
}

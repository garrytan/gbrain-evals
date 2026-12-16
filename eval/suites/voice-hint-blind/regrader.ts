/**
 * Standalone offline artifact-only regrader for VOICE-282549 v3 (keyless verification).
 *
 * Reads ONLY frozen artifact files from disk inside a hermetic keyless
 * environment (zero provider API keys, zero network calls), verifies every
 * SHA-256 commitment (including contract-cases.jsonl and optional managed block
 * and blind judge packets), recomputes the 5-axis scorecard from raw
 * predictions alone, and fails closed on ANY digest mismatch, score tamper,
 * stale block contract, or treatment-identity leak into judge packets.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { enterHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  renderBlindJudgePrompt,
  scanJudgePacketForLeakage,
  verifySealedBlindMapping,
} from './blind.ts';
import {
  FROZEN_CONTRACT_CASES_SHA256,
  FROZEN_GBRAIN_COMMIT,
  FROZEN_GBRAIN_PR,
  FROZEN_GBRAIN_TREE,
  canonicalJson,
  sha256Hex,
} from './contract.ts';
import {
  DEFAULT_CONTRACT_CASES_PATH,
  loadAllContractFixtures,
} from './fixtures.ts';
import { scoreVoiceHintRun } from './scorer.ts';
import {
  SCORING_AXES,
  VOICE_HINT_BLIND_BUNDLE_SCHEMA,
  type ArtifactBundleManifest,
  type BlindJudgePacket,
  type CandidatePrediction,
  type OfflineRegradeResult,
  type SealedBlindMapping,
  type VoiceHintScorecard,
} from './types.ts';

function writeAtomic(filePath: string, content: string): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, abs);
}

export interface WriteBundleInput {
  bundleDir: string;
  predictions: readonly CandidatePrediction[];
  scorecard: VoiceHintScorecard;
  blockText?: string;
  blindJudgePackets?: readonly BlindJudgePacket[];
  sealedBlindMapping?: SealedBlindMapping;
}

/**
 * Writes a verifiable artifact bundle (manifest.json with SHA-256 digests,
 * predictions.json, scorecard.json, optional block.md, and optional separated
 * blind/judge-inputs.json + blind/blind-mapping.sealed.json).
 */
export function writeArtifactBundle(input: WriteBundleInput): ArtifactBundleManifest {
  const dir = resolve(input.bundleDir);
  mkdirSync(dir, { recursive: true });

  const files: Record<string, string> = {};
  const recordFile = (relPath: string, content: string): void => {
    writeAtomic(join(dir, relPath), content);
    files[relPath] = sha256Hex(content);
  };

  recordFile('predictions.json', JSON.stringify(input.predictions, null, 2) + '\n');
  recordFile('scorecard.json', JSON.stringify(input.scorecard, null, 2) + '\n');
  if (input.blockText !== undefined) {
    recordFile('block.md', input.blockText);
  }
  if (input.blindJudgePackets !== undefined) {
    recordFile('blind/judge-inputs.json', JSON.stringify(input.blindJudgePackets, null, 2) + '\n');
  }
  if (input.sealedBlindMapping !== undefined) {
    recordFile('blind/blind-mapping.sealed.json', JSON.stringify(input.sealedBlindMapping, null, 2) + '\n');
  }

  const manifest: ArtifactBundleManifest = {
    schema: VOICE_HINT_BLIND_BUNDLE_SCHEMA,
    pinned_gbrain_pr: FROZEN_GBRAIN_PR,
    pinned_gbrain_commit: FROZEN_GBRAIN_COMMIT,
    pinned_gbrain_tree: FROZEN_GBRAIN_TREE,
    contract_cases_sha256: input.scorecard.contract_cases_sha256,
    files,
  };
  writeAtomic(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

/**
 * Regrades a saved artifact bundle strictly offline in a hermetic keyless
 * environment. Returns exact_match=true only when every digest matches,
 * every recomputed per-case 5-axis score matches scorecard.json verbatim,
 * and zero treatment-identity leakage exists in any blind judge packet.
 */
export function regradeArtifactBundle(
  bundleDir: string,
  contractCasesPath = DEFAULT_CONTRACT_CASES_PATH,
): OfflineRegradeResult {
  const herm = enterHermeticEnv('voice-hint-regrader');
  try {
    const dir = resolve(bundleDir);
    const verifiedDigests: OfflineRegradeResult['verified_digests'] = {};
    const mismatches: string[] = [];
    const blindLeakageViolations: string[] = [];
    let blindLeakageChecked = false;

    const manifestPath = join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return {
        ok: false,
        exact_match: false,
        bundle_dir: dir,
        verified_digests: verifiedDigests,
        blind_leakage_checked: false,
        blind_leakage_violations: [],
        mismatches: ['manifest.json missing from bundle directory'],
        recomputed_summary: null,
      };
    }

    let manifest: ArtifactBundleManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArtifactBundleManifest;
    } catch (err) {
      return {
        ok: false,
        exact_match: false,
        bundle_dir: dir,
        verified_digests: verifiedDigests,
        blind_leakage_checked: false,
        blind_leakage_violations: [],
        mismatches: [`manifest.json parse error: ${err instanceof Error ? err.message : String(err)}`],
        recomputed_summary: null,
      };
    }

    if (manifest.schema !== VOICE_HINT_BLIND_BUNDLE_SCHEMA) {
      mismatches.push(`manifest schema mismatch: expected ${VOICE_HINT_BLIND_BUNDLE_SCHEMA}, got ${String(manifest.schema)}`);
    }
    if (manifest.pinned_gbrain_commit !== FROZEN_GBRAIN_COMMIT) {
      mismatches.push(`pinned_gbrain_commit mismatch: expected ${FROZEN_GBRAIN_COMMIT}, got ${String(manifest.pinned_gbrain_commit)}`);
    }
    if (manifest.pinned_gbrain_tree !== FROZEN_GBRAIN_TREE) {
      mismatches.push(`pinned_gbrain_tree mismatch: expected ${FROZEN_GBRAIN_TREE}, got ${String(manifest.pinned_gbrain_tree)}`);
    }
    if (manifest.contract_cases_sha256 !== FROZEN_CONTRACT_CASES_SHA256) {
      mismatches.push(`manifest contract_cases_sha256 mismatch: expected ${FROZEN_CONTRACT_CASES_SHA256}, got ${String(manifest.contract_cases_sha256)}`);
    }

    const realDir = realpathSync(dir);
    const manifestFiles =
      manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files)
        ? manifest.files
        : {};

    for (const [relPath, expectedSha] of Object.entries(manifestFiles)) {
      const fullPath = resolve(dir, relPath);
      const relCheck = relative(dir, fullPath);
      if (isAbsolute(relPath) || relCheck.startsWith('..') || isAbsolute(relCheck) || relCheck.length === 0) {
        verifiedDigests[relPath] = { expected: expectedSha, actual: 'PATH_TRAVERSAL', matched: false };
        mismatches.push(`manifest_path_traversal: ${relPath}`);
        continue;
      }
      if (!existsSync(fullPath)) {
        verifiedDigests[relPath] = { expected: expectedSha, actual: 'MISSING', matched: false };
        mismatches.push(`digest_mismatch: missing file ${relPath}`);
        continue;
      }
      let realFull: string;
      try {
        realFull = realpathSync(fullPath);
      } catch (err) {
        verifiedDigests[relPath] = { expected: expectedSha, actual: 'UNRESOLVABLE', matched: false };
        mismatches.push(`manifest_unresolvable_path: ${relPath} (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      const realRel = relative(realDir, realFull);
      if (realRel.startsWith('..') || isAbsolute(realRel) || realRel.length === 0) {
        verifiedDigests[relPath] = { expected: expectedSha, actual: 'SYMLINK_ESCAPE', matched: false };
        mismatches.push(`manifest_path_traversal: symlink escape for ${relPath}`);
        continue;
      }
      if (!statSync(realFull).isFile()) {
        verifiedDigests[relPath] = { expected: expectedSha, actual: 'NON_FILE', matched: false };
        mismatches.push(`manifest_non_file_entry: ${relPath}`);
        continue;
      }
      const actualSha = sha256Hex(readFileSync(realFull));
      const matched = actualSha === expectedSha;
      verifiedDigests[relPath] = { expected: expectedSha, actual: actualSha, matched };
      if (!matched) {
        mismatches.push(`digest_mismatch: ${relPath} expected ${expectedSha}, got ${actualSha}`);
      }
    }

    if (!manifestFiles['predictions.json'] || !manifestFiles['scorecard.json']) {
      mismatches.push('manifest.files must declare predictions.json and scorecard.json');
    }
    for (const optionalRel of ['block.md', 'blind/judge-inputs.json', 'blind/blind-mapping.sealed.json']) {
      if (existsSync(join(dir, optionalRel)) && !manifestFiles[optionalRel]) {
        mismatches.push(`manifest_missing_file: ${optionalRel} exists on disk without a manifest SHA-256`);
      }
    }

    const fixtures = loadAllContractFixtures(contractCasesPath);
    const predPath = join(dir, 'predictions.json');
    const cardPath = join(dir, 'scorecard.json');
    if (!existsSync(predPath) || !existsSync(cardPath)) {
      return {
        ok: false,
        exact_match: false,
        bundle_dir: dir,
        verified_digests: verifiedDigests,
        blind_leakage_checked: false,
        blind_leakage_violations: [],
        mismatches: [...mismatches, 'predictions.json or scorecard.json missing'],
        recomputed_summary: null,
      };
    }

    let predictions: CandidatePrediction[];
    let storedCard: VoiceHintScorecard;
    let blockText: string | undefined;
    try {
      const parsedPreds = JSON.parse(readFileSync(predPath, 'utf8'));
      if (!Array.isArray(parsedPreds)) {
        throw new Error('predictions.json must be a JSON array');
      }
      predictions = parsedPreds as CandidatePrediction[];

      const parsedCard = JSON.parse(readFileSync(cardPath, 'utf8'));
      if (!parsedCard || typeof parsedCard !== 'object' || Array.isArray(parsedCard)) {
        throw new Error('scorecard.json must be a JSON object');
      }
      storedCard = parsedCard as VoiceHintScorecard;

      const blockPath = join(dir, 'block.md');
      blockText = existsSync(blockPath) ? readFileSync(blockPath, 'utf8') : undefined;
    } catch (err) {
      return {
        ok: false,
        exact_match: false,
        bundle_dir: dir,
        verified_digests: verifiedDigests,
        blind_leakage_checked: false,
        blind_leakage_violations: [],
        mismatches: [...mismatches, `artifact_parse_error: ${err instanceof Error ? err.message : String(err)}`],
        recomputed_summary: null,
      };
    }

    let recomputed: VoiceHintScorecard;
    try {
      recomputed = scoreVoiceHintRun(fixtures.all_cases, predictions, {
        contractCasesSha256: fixtures.contract_cases_sha256,
        ...(blockText !== undefined ? { blockText } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        exact_match: false,
        bundle_dir: dir,
        verified_digests: verifiedDigests,
        blind_leakage_checked: false,
        blind_leakage_violations: [],
        mismatches: [...mismatches, `regrade_scoring_error: ${err instanceof Error ? err.message : String(err)}`],
        recomputed_summary: null,
      };
    }

    // Verify stored scorecard's own canonical body hash AND full canonical equivalence
    const { scorecard_sha256: storedCardSha, ...storedCardBody } = storedCard;
    const storedBodyDigest = sha256Hex(canonicalJson(storedCardBody));
    if (storedBodyDigest !== storedCardSha) {
      mismatches.push(
        `regrade_mismatch: stored scorecard body hash=${storedBodyDigest} does not match stored scorecard_sha256=${String(storedCardSha)}`,
      );
    }
    if (recomputed.scorecard_sha256 !== storedCardSha) {
      mismatches.push(
        `regrade_mismatch: scorecard_sha256 stored=${String(storedCardSha)} recomputed=${recomputed.scorecard_sha256}`,
      );
    }
    if (canonicalJson(storedCard) !== canonicalJson(recomputed)) {
      mismatches.push('regrade_mismatch: canonical stored scorecard body differs from recomputed scorecard');
    }
    if (recomputed.overall_passed !== storedCard.overall_passed) {
      mismatches.push(
        `regrade_mismatch: overall_passed stored=${String(storedCard.overall_passed)} recomputed=${recomputed.overall_passed}`,
      );
    }
    if (!Array.isArray(storedCard.cases) || recomputed.cases.length !== storedCard.cases.length) {
      mismatches.push(
        `regrade_mismatch: case count stored=${Array.isArray(storedCard.cases) ? storedCard.cases.length : 'invalid'} recomputed=${recomputed.cases.length}`,
      );
    } else {
      for (let i = 0; i < recomputed.cases.length; i++) {
        const exp = recomputed.cases[i]!;
        const got = storedCard.cases[i]!;
        if (!got || exp.case_id !== got.case_id || exp.overall_passed !== got.overall_passed) {
          mismatches.push(
            `regrade_mismatch: case ${exp.case_id} stored=${String(got?.overall_passed)} recomputed=${exp.overall_passed}`,
          );
          continue;
        }
        for (const axis of SCORING_AXES) {
          if (exp.axes[axis].passed !== got.axes?.[axis]?.passed) {
            mismatches.push(
              `regrade_mismatch: case ${exp.case_id} axis ${axis} stored=${String(got.axes?.[axis]?.passed)} recomputed=${exp.axes[axis].passed}`,
            );
          }
        }
      }
    }

    // Verify optional blind packets & sealed mapping if either is present
    const blindPacketsPath = join(dir, 'blind/judge-inputs.json');
    const blindMappingPath = join(dir, 'blind/blind-mapping.sealed.json');
    const hasBlindPackets = existsSync(blindPacketsPath);
    const hasBlindMapping = existsSync(blindMappingPath);

    if (hasBlindPackets || hasBlindMapping) {
      blindLeakageChecked = true;
      if (hasBlindPackets !== hasBlindMapping) {
        mismatches.push(
          'blind_bundle_incomplete: blind/judge-inputs.json and blind/blind-mapping.sealed.json must be present together',
        );
      }

      let mapping: SealedBlindMapping | null = null;
      let extraForbidden: string[] = [];
      if (hasBlindMapping) {
        try {
          const parsedMapping = JSON.parse(readFileSync(blindMappingPath, 'utf8'));
          if (!verifySealedBlindMapping(parsedMapping)) {
            mismatches.push('blind_mapping_digest_mismatch');
          } else {
            mapping = parsedMapping;
            extraForbidden = mapping.entries.flatMap(e => [e.pair_id, e.slot_1_arm, e.slot_2_arm]);
          }
        } catch (err) {
          mismatches.push(`blind_mapping_parse_error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (hasBlindPackets) {
        try {
          const parsedPackets = JSON.parse(readFileSync(blindPacketsPath, 'utf8'));
          if (!Array.isArray(parsedPackets)) {
            mismatches.push('blind_packets_invalid: blind/judge-inputs.json must be a JSON array');
          } else {
            const packets = parsedPackets as BlindJudgePacket[];
            const seenPacketKeys = new Set<string>();
            const expectedKeys = new Set<string>();
            if (mapping) {
              for (const entry of mapping.entries) {
                expectedKeys.add(`${entry.blind_id}:forward`);
                expectedKeys.add(`${entry.blind_id}:swapped`);
              }
            }

            for (const pkt of packets) {
              if (
                !pkt ||
                typeof pkt !== 'object' ||
                typeof pkt.blind_id !== 'string' ||
                (pkt.order_pass !== 'forward' && pkt.order_pass !== 'swapped') ||
                !Array.isArray(pkt.rubric_criteria)
              ) {
                mismatches.push('blind_packet_schema_invalid: malformed packet entry');
                continue;
              }
              const key = `${pkt.blind_id}:${pkt.order_pass}`;
              if (seenPacketKeys.has(key)) {
                mismatches.push(`blind_packet_duplicate: ${key}`);
              }
              seenPacketKeys.add(key);
              if (mapping && !expectedKeys.has(key)) {
                mismatches.push(`blind_packet_unexpected: ${key} not in sealed mapping`);
              }

              const { packet_sha256, ...packetBody } = pkt;
              const recomputedPktSha = sha256Hex(canonicalJson(packetBody));
              if (recomputedPktSha !== packet_sha256) {
                mismatches.push(`blind_packet_digest_mismatch: ${pkt.blind_id}(${pkt.order_pass})`);
              }

              const expectedRendered = renderBlindJudgePrompt({
                blind_id: pkt.blind_id,
                literal_input: pkt.literal_input,
                context_neutral: pkt.context_neutral,
                candidate_1: pkt.candidate_1,
                candidate_2: pkt.candidate_2,
                rubric_criteria: pkt.rubric_criteria,
              });
              if (pkt.rendered_prompt !== expectedRendered) {
                mismatches.push(`blind_packet_prompt_mismatch: ${pkt.blind_id}(${pkt.order_pass})`);
              }

              const leaks = scanJudgePacketForLeakage(pkt, extraForbidden);
              if (leaks.length > 0) {
                blindLeakageViolations.push(`${pkt.blind_id}(${pkt.order_pass}): ${leaks.join(', ')}`);
              }
            }

            if (mapping) {
              for (const expKey of expectedKeys) {
                if (!seenPacketKeys.has(expKey)) {
                  mismatches.push(`blind_packet_missing: ${expKey} absent from blind/judge-inputs.json`);
                }
              }
            }
            if (blindLeakageViolations.length > 0) {
              mismatches.push(`treatment_identity_leaked_to_judge: ${blindLeakageViolations.join('; ')}`);
            }
          }
        } catch (err) {
          mismatches.push(`blind_packets_parse_error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    const exactMatch = mismatches.length === 0 && blindLeakageViolations.length === 0;
    return {
      ok: exactMatch && recomputed.overall_passed,
      exact_match: exactMatch,
      bundle_dir: dir,
      verified_digests: verifiedDigests,
      blind_leakage_checked: blindLeakageChecked,
      blind_leakage_violations: blindLeakageViolations,
      mismatches,
      recomputed_summary: recomputed.summary,
    };
  } finally {
    herm.restore();
  }
}

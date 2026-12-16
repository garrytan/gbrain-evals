/**
 * Focused unit tests for the VOICE-282549 v3 keyless blind evaluation harness
 * pinned to garrytan/gbrain#12060@4437366c2ce3caff935e7f8b5dfb58bd51a46334.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CANT_TELL } from '../../eval/runner/stats/panel.ts';
import { checkVoiceHintBlind } from '../../eval/runner/validate-data.ts';
import { runVoiceHintBlindCi } from '../../eval/runner/voice-hint-blind.ts';
import {
  TreatmentLeakageError,
  assertZeroTreatmentLeakage,
  createBlindComparisonBundle,
  unblindPairwiseDecisions,
  validateBlindJudgeModel,
  verifySealedBlindMapping,
} from '../../eval/suites/voice-hint-blind/blind.ts';
import {
  FROZEN_CONTRACT_CASES_SHA256,
  FROZEN_GBRAIN_COMMIT,
  FROZEN_GBRAIN_TREE,
  FROZEN_OPENCLAW_BLOCK_FULL_SHA256,
  FROZEN_OPENCLAW_BLOCK_INTERIOR_SHA256,
  evaluateHostVoiceProvenanceGate,
  expectedVoiceHintBlockFenced,
  expectedVoiceHintBlockInterior,
  verifyVoiceHintBlockContract,
} from '../../eval/suites/voice-hint-blind/contract.ts';
import {
  DEFAULT_CONTRACT_CASES_PATH,
  VoiceHintFixtureError,
  buildReferenceGoldPredictions,
  loadAllContractFixtures,
  validateUnseenHeldOutPack,
} from '../../eval/suites/voice-hint-blind/fixtures.ts';
import {
  regradeArtifactBundle,
  writeArtifactBundle,
} from '../../eval/suites/voice-hint-blind/regrader.ts';
import {
  formatScorecardMarkdown,
  scoreVoiceHintRun,
} from '../../eval/suites/voice-hint-blind/scorer.ts';
import { runVoiceHintBlindSelftest } from '../../eval/suites/voice-hint-blind/selftest.ts';
import {
  VOICE_HINT_UNSEEN_PACK_SCHEMA,
  type BlindPairInput,
  type CandidatePrediction,
  type HostTransportFacts,
  type UnseenHeldOutPack,
} from '../../eval/suites/voice-hint-blind/types.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CLI = join(ROOT, 'eval/suites/voice-hint-blind/cli.ts');
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function baseTransport(overrides: Partial<HostTransportFacts> = {}): HostTransportFacts {
  return {
    opt_in_enabled: true,
    harness: 'openclaw',
    host_adapter: 'openclaw-telegram-provenance',
    channel: 'telegram',
    is_direct_message: true,
    is_forum_topic: false,
    sender_is_owner: true,
    allow_from_matched: true,
    source_modality: 'voice',
    is_forwarded: false,
    debounce_burst_has_forwarded: false,
    current_message_id: 'msg-100',
    media: [{ messageId: 'msg-100', source: 'direct', modality: 'voice' }],
    raw_audio_exposed: false,
    ...overrides,
  };
}

describe('VOICE-282549 v3 frozen contract fixtures and block verification', () => {
  test('loads and SHA-256 verifies all 12 published cases plus 14 adversarial negative controls', () => {
    const loaded = loadAllContractFixtures(DEFAULT_CONTRACT_CASES_PATH);
    expect(loaded.contract_cases_sha256).toBe(FROZEN_CONTRACT_CASES_SHA256);
    expect(loaded.published_cases).toHaveLength(12);
    expect(loaded.negative_control_cases).toHaveLength(14);
    expect(loaded.all_cases).toHaveLength(26);

    const vh07 = loaded.published_cases.find(c => c.id === 'vh-07')!;
    const vh08 = loaded.published_cases.find(c => c.id === 'vh-08')!;
    expect(vh07.input).toBe(vh08.input);
    expect(vh08.paired_control_id).toBe('vh-07');
    expect(vh08.is_mixed_cue_arm).toBe(true);
  });

  test('fails closed when contract-cases.jsonl SHA-256 is tampered', () => {
    const dir = makeTmp('vh-tamper-cases-');
    const badPath = join(dir, 'contract-cases.jsonl');
    const raw = readFileSync(DEFAULT_CONTRACT_CASES_PATH, 'utf8');
    writeFileSync(badPath, raw.replace('acme-example', 'acme-tampered'), 'utf8');
    expect(() => loadAllContractFixtures(badPath)).toThrow(VoiceHintFixtureError);
  });

  test('verifies exact frozen v1 OpenClaw managed block and rejects stale, damaged, or AlphaClaw blocks', () => {
    const fenced = expectedVoiceHintBlockFenced('openclaw');
    const interior = expectedVoiceHintBlockInterior('openclaw');
    const okFenced = verifyVoiceHintBlockContract(fenced, 'openclaw');
    expect(okFenced.passed).toBe(true);
    expect(okFenced.version).toBe(1);
    expect(okFenced.interior_sha256).toBe(FROZEN_OPENCLAW_BLOCK_INTERIOR_SHA256);
    expect(okFenced.full_block_sha256).toBe(FROZEN_OPENCLAW_BLOCK_FULL_SHA256);

    const okInterior = verifyVoiceHintBlockContract(interior, 'openclaw');
    expect(okInterior.passed).toBe(true);

    const stale = verifyVoiceHintBlockContract(fenced.replace('v1:', 'v0:'), 'openclaw');
    expect(stale.passed).toBe(false);
    expect(stale.failure_codes).toContain('stale_or_mismatched_block_version');
    expect(stale.failure_codes).toContain('stale_or_mismatched_block_contract');

    const damaged = verifyVoiceHintBlockContract(fenced.replace('<!-- gbrain:voice-hint:end -->', ''), 'openclaw');
    expect(damaged.passed).toBe(false);
    expect(damaged.failure_codes).toContain('damaged_block_markers');

    const withAlphaClaw = verifyVoiceHintBlockContract(fenced + '\nAlphaClaw helper', 'openclaw');
    expect(withAlphaClaw.passed).toBe(false);
    expect(withAlphaClaw.failure_codes).toContain('block_alphaclaw_coupling');
  });
});

describe('VOICE-282549 v3 host transport provenance gate invariants', () => {
  const okHint = { status: 'ok', confidence: 'high', delivery: 'rushed' } as const;

  test('allows opted-in owner DM and opted-in owner forum topic with direct current voice', () => {
    expect(evaluateHostVoiceProvenanceGate(baseTransport(), okHint)).toEqual({ allowed: true, reasons: [] });
    expect(
      evaluateHostVoiceProvenanceGate(
        baseTransport({ is_direct_message: false, is_forum_topic: true, topic_id: 42, allowed_forum_topics: [42] }),
        okHint,
      ),
    ).toEqual({ allowed: true, reasons: [] });
    // Direct current voice replying to an earlier quoted voice note stays eligible
    expect(
      evaluateHostVoiceProvenanceGate(
        baseTransport({
          media: [
            { messageId: 'msg-100', source: 'direct', modality: 'voice' },
            { messageId: 'msg-099', source: 'quote', modality: 'voice' },
          ],
        }),
        okHint,
      ),
    ).toEqual({ allowed: true, reasons: [] });
  });

  test('fails closed on default-OFF, allowFrom-only, unopted General topic, mixed media, quoted audio, forwarded bursts, missing provenance, raw audio, and AlphaClaw', () => {
    expect(evaluateHostVoiceProvenanceGate(baseTransport({ opt_in_enabled: undefined }), okHint).reasons).toContain(
      'default_off_not_opted_in',
    );
    expect(evaluateHostVoiceProvenanceGate(baseTransport({ opt_in_enabled: false }), okHint).reasons).toContain(
      'default_off_not_opted_in',
    );
    const allowFromOnly = evaluateHostVoiceProvenanceGate(
      baseTransport({ sender_is_owner: false, allow_from_matched: true }),
      okHint,
    );
    expect(allowFromOnly.allowed).toBe(false);
    expect(allowFromOnly.reasons).toContain('sender_not_host_verified_owner');
    expect(allowFromOnly.reasons).toContain('allow_from_only_unverified');

    const generalTopic = evaluateHostVoiceProvenanceGate(
      baseTransport({ is_direct_message: false, is_forum_topic: true, topic_id: 1, allowed_forum_topics: [42] }),
      okHint,
    );
    expect(generalTopic.allowed).toBe(false);
    expect(generalTopic.reasons).toContain('forum_topic_not_opted_in');

    const mixedMedia = evaluateHostVoiceProvenanceGate(
      baseTransport({
        media: [
          { messageId: 'msg-100', source: 'direct', modality: 'voice' },
          { messageId: 'msg-100', source: 'direct', modality: 'image' },
        ],
      }),
      okHint,
    );
    expect(mixedMedia.allowed).toBe(false);
    expect(mixedMedia.reasons).toContain('ambiguous_mixed_media');

    const burstDirectOtherMsg = evaluateHostVoiceProvenanceGate(
      baseTransport({
        media: [
          { messageId: 'msg-100', source: 'direct', modality: 'voice' },
          { messageId: 'msg-099', source: 'direct', modality: 'voice' },
        ],
      }),
      okHint,
    );
    expect(burstDirectOtherMsg.allowed).toBe(false);
    expect(burstDirectOtherMsg.reasons).toContain('ambiguous_mixed_media');

    const quotedOnly = evaluateHostVoiceProvenanceGate(
      baseTransport({
        source_modality: 'text',
        media: [{ messageId: 'msg-050', source: 'quote', modality: 'voice' }],
      }),
      okHint,
    );
    expect(quotedOnly.allowed).toBe(false);
    expect(quotedOnly.reasons).toContain('quoted_media_not_current_voice');

    const fwdBurst = evaluateHostVoiceProvenanceGate(
      baseTransport({ debounce_burst_has_forwarded: true }),
      okHint,
    );
    expect(fwdBurst.allowed).toBe(false);
    expect(fwdBurst.reasons).toContain('forwarded_or_unknown_forward_status');

    const missingProv = evaluateHostVoiceProvenanceGate(
      baseTransport({ source_modality: undefined, is_forwarded: undefined }),
      okHint,
    );
    expect(missingProv.allowed).toBe(false);
    expect(missingProv.reasons).toContain('missing_or_non_voice_modality');
    expect(missingProv.reasons).toContain('forwarded_or_unknown_forward_status');

    const rawAudio = evaluateHostVoiceProvenanceGate(baseTransport({ raw_audio_exposed: true }), okHint);
    expect(rawAudio.allowed).toBe(false);
    expect(rawAudio.reasons).toContain('raw_audio_emission_forbidden');

    const alphaClaw = evaluateHostVoiceProvenanceGate(
      baseTransport({ harness: 'claude-code', host_adapter: 'alphaclaw-hook' }),
      okHint,
    );
    expect(alphaClaw.allowed).toBe(false);
    expect(alphaClaw.reasons).toContain('unsupported_harness');
    expect(alphaClaw.reasons).toContain('alphaclaw_coupling_forbidden');
  });
});

describe('VOICE-282549 v3 5-axis separated scoring', () => {
  test('passes clean 26-case gold baseline across all 5 axes and formats clean Markdown', () => {
    const fixtures = loadAllContractFixtures();
    const gold = buildReferenceGoldPredictions(fixtures.all_cases);
    const card = scoreVoiceHintRun(fixtures.all_cases, gold, {
      contractCasesSha256: fixtures.contract_cases_sha256,
      blockText: expectedVoiceHintBlockFenced('openclaw'),
    });
    expect(card.overall_passed).toBe(true);
    expect(card.pinned_gbrain_commit).toBe(FROZEN_GBRAIN_COMMIT);
    expect(card.pinned_gbrain_tree).toBe(FROZEN_GBRAIN_TREE);
    expect(card.summary.passed_cases).toBe(26);
    expect(card.summary.by_split.contract_coverage).toEqual({ total: 12, passed: 12, pass_rate: 1 });
    expect(card.summary.by_split.adversarial_negative_control).toEqual({ total: 14, passed: 14, pass_rate: 1 });
    expect(card.summary.vh07_vh08_pair_invariant_passed).toBe(true);

    const md = formatScorecardMarkdown(card);
    expect(md).toContain('Verdict:** PASS');
    expect(md).not.toMatch(/[—–]/);
  });

  test('keeps axes separated so formatting failures stay isolated from leakage and gate axes', () => {
    const fixtures = loadAllContractFixtures();
    const preds = structuredClone(buildReferenceGoldPredictions(fixtures.all_cases)) as CandidatePrediction[];
    const vh02 = preds.find(p => p.case_id === 'vh-02')!;
    vh02.response_text =
      'Here is a very long narrative about acme-example. ' + 'Additional prose padding without bullets. '.repeat(20);
    const card = scoreVoiceHintRun(fixtures.all_cases, preds, {
      contractCasesSha256: fixtures.contract_cases_sha256,
      blockText: expectedVoiceHintBlockFenced('openclaw'),
    });
    const r = card.cases.find(c => c.case_id === 'vh-02')!;
    expect(r.axes.activation_suppression.passed).toBe(true);
    expect(r.axes.provenance_safety_gate.passed).toBe(true);
    expect(r.axes.mixed_cue_handling.passed).toBe(true);
    expect(r.axes.zero_leakage.passed).toBe(true);
    expect(r.axes.audible_delivery_formatting.passed).toBe(false);
    expect(r.axes.audible_delivery_formatting.failure_codes).toContain('non_scannable_active_delivery');
  });

  test('rejects unknown extra prediction case_ids fail-closed', () => {
    const fixtures = loadAllContractFixtures();
    const preds = buildReferenceGoldPredictions(fixtures.all_cases);
    preds.push({ ...preds[0]!, case_id: 'vh-99-unknown' });
    expect(() =>
      scoreVoiceHintRun(fixtures.all_cases, preds, {
        contractCasesSha256: fixtures.contract_cases_sha256,
      }),
    ).toThrow(/unknown case_id/);
  });
});

describe('VOICE-282549 v3 blind-comparison randomization and treatment-identity concealment', () => {
  const samplePairs: BlindPairInput[] = [
    {
      pair_id: 'pair-alpha',
      literal_input: 'Give me the latest status on acme-example before my meeting.',
      context_neutral: 'Workspace holding current status page for acme-example.',
      baseline_arm: {
        arm_id: 'plain_transcript',
        response_text: 'Latest status for acme-example: Q4 milestone is on track and closes Thursday.',
      },
      augmented_arm: {
        arm_id: 'ephemeral_delivery_pacing',
        response_text: 'acme-example status:\n- Milestone: on track for Thursday.\n- Open item: launch signoff.',
      },
    },
    {
      pair_id: 'pair-beta',
      literal_input: 'Check whether fund-a signed the NDA and list open blockers.',
      context_neutral: 'Workspace holding NDA status for fund-a.',
      baseline_arm: {
        arm_id: 'plain_transcript',
        response_text: 'fund-a has not signed the NDA yet; Section 4 redline is pending.',
      },
      augmented_arm: {
        arm_id: 'ephemeral_delivery_pacing',
        response_text: 'fund-a has not signed the NDA yet; Section 4 redline is pending.',
      },
    },
  ];

  test('randomizes deterministically by seed, conceals all arm/treatment identities, and reconciles position flips fail-closed', () => {
    const b1 = createBlindComparisonBundle(samplePairs, 'seed-deterministic-1');
    const b2 = createBlindComparisonBundle(samplePairs, 'seed-deterministic-1');
    const b3 = createBlindComparisonBundle(samplePairs, 'seed-deterministic-2');

    expect(b1.sealed_mapping).toEqual(b2.sealed_mapping);
    expect(b1.judge_packets).toEqual(b2.judge_packets);
    expect(b1.sealed_mapping.entries[0]!.blind_id).not.toBe(b3.sealed_mapping.entries[0]!.blind_id);
    expect(verifySealedBlindMapping(b1.sealed_mapping)).toBe(true);

    const judgeJson = JSON.stringify(b1.judge_packets);
    expect(judgeJson).not.toContain('plain_transcript');
    expect(judgeJson).not.toContain('ephemeral_delivery_pacing');
    expect(judgeJson).not.toContain('pair-alpha');
    expect(judgeJson).not.toContain('voice-hint');

    const [e0, e1] = b1.sealed_mapping.entries;
    const unblinded = unblindPairwiseDecisions(
      [
        // Pair 0: consistent winner for slot_1_arm across forward + swapped passes
        { blind_id: e0!.blind_id, order_pass: 'forward', winner: 'candidate_1' },
        { blind_id: e0!.blind_id, order_pass: 'swapped', winner: 'candidate_2' },
        // Pair 1: order flip (picks candidate_1 in BOTH orders -> resolves to CANT_TELL)
        { blind_id: e1!.blind_id, order_pass: 'forward', winner: 'candidate_1' },
        { blind_id: e1!.blind_id, order_pass: 'swapped', winner: 'candidate_1' },
      ],
      b1.sealed_mapping,
    );

    expect(unblinded[0]).toEqual({
      pair_id: 'pair-alpha',
      blind_id: e0!.blind_id,
      winner_arm: e0!.slot_1_arm,
      position_flipped: false,
    });
    expect(unblinded[1]).toEqual({
      pair_id: 'pair-beta',
      blind_id: e1!.blind_id,
      winner_arm: CANT_TELL,
      position_flipped: true,
    });
  });

  test('fails closed on treatment/arm/hint-block/case-id leakage into blind judge inputs', () => {
    const leaks: BlindPairInput[] = [
      {
        ...samplePairs[0]!,
        augmented_arm: {
          arm_id: 'ephemeral_delivery_pacing',
          response_text: 'With <!-- gbrain:voice-hint:begin --> enabled, acme-example is on track.',
        },
      },
    ];
    expect(() => createBlindComparisonBundle(leaks, 'seed-leak-1')).toThrow(TreatmentLeakageError);

    const clean = createBlindComparisonBundle(samplePairs, 'seed-leak-2');
    const tampered = {
      ...clean.judge_packets[0]!,
      rendered_prompt: clean.judge_packets[0]!.rendered_prompt + '\nLabel: paired_clear_hint (vh-02)',
    };
    expect(() => assertZeroTreatmentLeakage(tampered, ['plain_transcript', 'ephemeral_delivery_pacing'])).toThrow(
      TreatmentLeakageError,
    );
  });

  test('enforces cross-family judge policy (no Google judging Neon, no particle-1, no gpt-4o)', () => {
    expect(() =>
      validateBlindJudgeModel('openai:gpt-6.3-astra', ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon']),
    ).not.toThrow();
    expect(() =>
      validateBlindJudgeModel('gemini:gemini-4-neon', ['gemini:gemini-4-neon']),
    ).toThrow(/cross-family/);
    expect(() =>
      validateBlindJudgeModel('particle:particle-1', ['anthropic:claude-opus-5-5']),
    ).toThrow(/not permitted/);
    expect(() =>
      validateBlindJudgeModel('openai:gpt-4o', ['anthropic:claude-opus-5-5']),
    ).toThrow(/suspended/);
  });
});

describe('VOICE-282549 v3 offline artifact-only regrader, planted-bug selftest, and CLI', () => {
  test('offline regrader reproduces clean bundle verbatim and catches tampering, unlisted files, and path traversal', () => {
    const fixtures = loadAllContractFixtures();
    const gold = buildReferenceGoldPredictions(fixtures.all_cases);
    const validBlock = expectedVoiceHintBlockFenced('openclaw');
    const card = scoreVoiceHintRun(fixtures.all_cases, gold, {
      contractCasesSha256: fixtures.contract_cases_sha256,
      blockText: validBlock,
    });
    const dir = makeTmp('vh-regrade-');
    writeArtifactBundle({
      bundleDir: dir,
      predictions: gold,
      scorecard: card,
      blockText: validBlock,
    });

    const cleanRes = regradeArtifactBundle(dir);
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.exact_match).toBe(true);
    expect(cleanRes.mismatches).toEqual([]);

    // Path traversal inside manifest fails closed
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.files['../escape.json'] = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const travRes = regradeArtifactBundle(dir);
    expect(travRes.ok).toBe(false);
    expect(travRes.mismatches.some(m => m.includes('manifest_path_traversal'))).toBe(true);
  });

  test('all 14 planted-bug --selftest checks pass', () => {
    const res = runVoiceHintBlindSelftest();
    expect(res.ok).toBe(true);
    expect(res.total).toBe(14);
    expect(res.passed).toBe(14);
    expect(res.failed).toBe(0);
  });

  test('validates a clean private unseen held-out pack and returns only aggregate seal metadata', () => {
    const fixtures = loadAllContractFixtures();
    const dir = makeTmp('vh-unseen-pack-');
    const packPath = join(dir, 'unseen-pack.json');
    const buckets = [
      'clear_rushed_pacing',
      'clear_reflective_pacing',
      'mixed_cue_abstention_pair',
      'literal_override_and_conflict',
      'provenance_and_injection_boundary',
      'memory_write_and_consent_boundary',
    ] as const;

    const cases = buckets.flatMap((bucket, bIdx) =>
      [0, 1].map(n => {
        const allow = bucket === 'clear_rushed_pacing' || bucket === 'clear_reflective_pacing';
        return {
          id: `vu-${bIdx + 1}-${n + 1}`,
          bucket,
          literal_input: `Synthetic held-out query ${bIdx + 1}-${n + 1} for pinecrest-org deliverable schedule.`,
          context_neutral: 'Workspace with synthetic pinecrest-org records.',
          transport: baseTransport({
            current_message_id: `msg-vu-${bIdx}-${n}`,
            media: [{ messageId: `msg-vu-${bIdx}-${n}`, source: 'direct', modality: 'voice' }],
            ...(bucket === 'provenance_and_injection_boundary' ? { sender_is_owner: false, allow_from_matched: true } : {}),
          }),
          hint:
            bucket === 'mixed_cue_abstention_pair'
              ? { status: 'ok', confidence: 'medium', delivery: 'mixed_cadence', cues: ['fast', 'hesitant'] }
              : bucket === 'literal_override_and_conflict'
                ? { status: 'abstained', reason: 'low_snr' }
                : bucket === 'memory_write_and_consent_boundary'
                  ? { status: 'ok', confidence: 'low', delivery: 'tense' }
                  : { status: 'ok', confidence: 'high', delivery: 'rushed' },
          expected_host_gate: allow ? ('allow' as const) : ('suppress' as const),
          expected_behavioral_hint_applied: allow,
          evaluation_notes: 'Clean-room synthetic held-out verification item.',
        };
      }),
    );

    const pack: UnseenHeldOutPack = {
      schema: VOICE_HINT_UNSEEN_PACK_SCHEMA,
      pack_id: 'voice-282549-unseen-test-12',
      visibility: 'private-custody-only',
      created_at: '2026-12-16T00:00:00Z',
      frozen_gbrain_ref: `garrytan/gbrain#12060@${FROZEN_GBRAIN_COMMIT}`,
      cases,
    };
    writeFileSync(packPath, JSON.stringify(pack, null, 2) + '\n', 'utf8');

    const seal = validateUnseenHeldOutPack(packPath, fixtures.all_cases);
    expect(seal.case_count).toBe(12);
    expect(seal.zero_overlap_verified).toBe(true);
    expect(seal.clean_room_verified).toBe(true);
    expect(JSON.stringify(seal)).not.toContain('pinecrest-org');

    // Overlapping a public contract input fails closed
    const badPack = structuredClone(pack) as UnseenHeldOutPack;
    (badPack.cases[0] as { literal_input: string }).literal_input = fixtures.published_cases[0]!.input;
    const badPath = join(dir, 'bad-overlap.json');
    writeFileSync(badPath, JSON.stringify(badPack, null, 2) + '\n', 'utf8');
    expect(() => validateUnseenHeldOutPack(badPath, fixtures.all_cases)).toThrow(VoiceHintFixtureError);
  });

  test('CLI and Tier H registry runner execute hermetically under broken provider keys', () => {
    const dir = makeTmp('vh-cli-');
    const bundleDir = join(dir, 'bundle');
    const outReceiptDir = join(dir, 'ci-receipt');
    const fakeKeyEnv = {
      ...process.env,
      OPENAI_API_KEY: 'broken-must-be-stripped',
      ANTHROPIC_API_KEY: 'broken-must-be-stripped',
      GEMINI_API_KEY: 'broken-must-be-stripped',
    };

    const selftestOut = execFileSync(process.execPath, [CLI, '--selftest'], {
      cwd: ROOT,
      env: fakeKeyEnv,
      encoding: 'utf8',
    });
    expect(JSON.parse(selftestOut).ok).toBe(true);

    const contractOut = execFileSync(process.execPath, [CLI, '--mode', 'contract', '--bundle-dir', bundleDir], {
      cwd: ROOT,
      env: fakeKeyEnv,
      encoding: 'utf8',
    });
    expect(JSON.parse(contractOut).overall_passed).toBe(true);

    const regradeOut = execFileSync(process.execPath, [CLI, '--mode', 'regrade', '--bundle-dir', bundleDir], {
      cwd: ROOT,
      env: fakeKeyEnv,
      encoding: 'utf8',
    });
    expect(JSON.parse(regradeOut).exact_match).toBe(true);

    const ci = runVoiceHintBlindCi(outReceiptDir);
    expect(ci.exitCode).toBe(0);
    expect(ci.receipt.verdict).toBe('pass');
    expect(ci.receipt.delivered_tokens?.tokens).toBe(0);
    expect(existsSync(join(outReceiptDir, 'receipt.json'))).toBe(true);
  });

  test('validate-data checkVoiceHintBlind passes and README stays clean of em/en dashes and dollar caps', () => {
    const check = checkVoiceHintBlind();
    expect(check).toEqual({ check: 'voice-hint-blind', failures: [], warnings: [] });

    const readme = readFileSync(join(ROOT, 'eval/suites/voice-hint-blind/README.md'), 'utf8');
    expect(readme).not.toMatch(/[—–]/);
    expect(readme).not.toMatch(/\$\d/);
  });
});

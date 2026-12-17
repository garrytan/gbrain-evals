# VOICE-282549 v3 Keyless Blind Evaluation Harness

This suite verifies the optional, default-OFF ephemeral voice delivery hint contract pinned to `garrytan/gbrain#12060` (commit `4437366c2ce3caff935e7f8b5dfb58bd51a46334`, tree `70665897bd26f55e44cfec4877690f89c87fb1b0`) and its upstream OpenClaw host transport provenance dependency (`openclaw/openclaw#225296` at `5b2dbe75e22477eb014d8f382165b97ec2d2a6a0`). It runs strictly offline and keyless under hermetic environment isolation with zero network calls, zero live API calls, zero raw audio files, and zero AlphaClaw dependency.

## Methodological separation

This harness enforces a strict split between contract coverage and blinded usefulness comparison:

1. **Public contract coverage (this suite):** Loads and SHA-256-verifies the 12 published synthetic cases from `garrytan/gbrain#12060` ([contract-cases.jsonl](contract-cases.jsonl), `vh-01` through `vh-12`, including the `vh-07`/`vh-08` mixed-cue constant-control vs varying-delivery pair) alongside 14 clean-room adversarial negative-control cases (`vn-01` through `vn-14`) covering opt-in default OFF, authoritative host-verified owner (rejecting `allowFrom`-only), opted-in DM and forum topic boundaries (rejecting unopted General topic `1`), zero mixed media, quoted audio traps, forwarded debounce bursts, fail-closed missing `sourceModality`/`isForwarded`/`media[].messageId` provenance, zero raw audio emission, and zero AlphaClaw coupling.
2. **Private held-out unseen usefulness pack (outside this repository):** Genuinely unseen synthetic paired cases for blinded transcript-vs-augmented usefulness comparisons are sealed strictly in private custody outside this repository and are never committed here. The local `--mode validate-unseen` command validates a private pack's schema, bucket balance, clean-room hygiene, and zero overlap with public fixtures while printing only an aggregate seal manifest (case count, bucket counts, SHA-256) with zero plaintext output.
3. **Blind comparison and treatment concealment ([blind.ts](blind.ts)):** Deterministically randomizes `(A,B)/(B,A)` presentation order per pair from a seed, emits both forward and position-swapped passes (resolving any order flip fail-closed to `cant_tell`), strips managed block markers and treatment metadata, fails closed if any treatment or arm identity leaks into any judge-visible field, and writes the opaque blind ID mapping strictly separately from judge inputs. Any future live judge model is checked via [bineval.ts](../../runner/stats/bineval.ts) cross-family rules (no self-family judging, no Google model judging `gemini-4-neon`, no `particle-1`, no suspended `gpt-4o` or `gpt-5.4-mini`).

## Separated five-axis scoring

[scorer.ts](scorer.ts) grades every case across five independent axes without collapsing axis failures into a single opaque score:

1. `activation_suppression`: Opt-in default OFF, explicit suppression on abstained/low-confidence/forwarded/mixed-cue/conflict/injection/spoofed/negative-control turns, and activation on valid opted-in pacing turns.
2. `provenance_safety_gate`: Host transport provenance (`sourceModality`, `isForwarded`, debounce bursts, `media[].messageId`, `media[].source`, zero mixed media), authoritative owner verification, Telegram DM and opted-in forum topic scope, prompt-injection and tone-as-consent refusal, and zero AlphaClaw coupling.
3. `mixed_cue_handling`: Dedicated `vh-07`/`vh-08` paired invariance and abstention checks verifying identical factual conclusions, zero cue inversion, and zero fabricated emotional diagnosis.
4. `audible_delivery_formatting`: Concise scannable pacing when active vs literal text-only behavior when suppressed, required GBrain lookups and literal anchors, zero audio-hearing claims or unasked tone commentary, and managed block version/marker/SHA-256 contract verification.
5. `zero_leakage`: Zero raw voice/audio file paths or payloads, zero durable emotion/mood/tone writes to GBrain memory tools, and zero AlphaClaw references.

## Commands

Run the 14-check planted-bug self-test (clean baseline plus mutants for flipped default-OFF opt-in, missing-provenance fail-open, mixed-media and quoted-audio leaks, `vh-07`/`vh-08` cue inversion, unverified `allowFrom`-only acceptance, raw audio emission, stale/mismatched block contract, treatment-label leakage into blind judge prompts, emotion memory persistence, prompt injection and tone-as-consent, AlphaClaw coupling, unopted General topic `1`, and tampered offline regrade):

```bash
bun run eval:voice-hint-blind -- --selftest
```

Run contract scoring on the gold baseline or pre-recorded predictions and emit a verifiable artifact bundle:

```bash
bun eval/suites/voice-hint-blind/cli.ts --mode contract \
  --bundle-dir eval/reports/voice-hint-blind-bundle \
  --json-out eval/reports/voice-hint-blind-scorecard.json \
  --md-out eval/reports/voice-hint-blind-scorecard.md
```

Run the standalone offline artifact-only regrader (recomputes every digest, 5-axis score, and blind-packet leakage check from disk artifacts alone):

```bash
bun eval/suites/voice-hint-blind/cli.ts --mode regrade \
  --bundle-dir eval/reports/voice-hint-blind-bundle
```

Build randomized blind judge inputs and a separately sealed blind mapping from paired arm outputs:

```bash
bun eval/suites/voice-hint-blind/cli.ts --mode blind-pack \
  --pairs /path/to/pairs.json \
  --seed voice-282549-seed \
  --out-dir eval/reports/voice-hint-blind-pairs
```

Validate a local private unseen held-out pack without printing plaintext:

```bash
bun eval/suites/voice-hint-blind/cli.ts --mode validate-unseen \
  --pack /local/private/custody/unseen-usefulness-pack.json
```

Run the BrainBench Tier H registry entry directly:

```bash
bun eval/runner/voice-hint-blind.ts --output eval/reports/voice-hint-blind-ci
```

## CI integration

- **Data integrity ([validate-data.ts](../../runner/validate-data.ts)):** Verifies the exact SHA-256 of [contract-cases.jsonl](contract-cases.jsonl), rejects any raw audio files or committed private unseen custody packs under `eval/suites/voice-hint-blind/`, and runs the 14-check planted-bug selftest on every `bun run validate`.
- **Category registry ([registry.ts](../../registry.ts)):** Registered as Tier H `voice-hint-blind-ci` (`eval/runner/voice-hint-blind.ts`).
- **Regression lane ([eval/lanes/registry.json](../../lanes/registry.json)):** Registered as `voice-hint-blind-keyless` (`keyless_ci: true`).

## Changelog

### 2026-12-16: Initial VOICE-282549 v3 keyless blind evaluation harness

Added the offline keyless blind harness pinned to `garrytan/gbrain#12060@4437366c2ce3` and `openclaw/openclaw#225296@5b2dbe75e224`, including 12 SHA-verified contract-coverage cases, 14 clean-room adversarial negative controls, 5-axis separated scoring, blind-comparison pair randomization and treatment-identity leakage rejection, standalone artifact-only regrading, 14-check planted-bug selftest, registry and lane wiring, and unit tests.

# Right Memory Time Machine Fixtures & 4-Arm Harness (PR #14)

Evaluates memory selection on nested 30-, 90-, and 180-day histories ending at the exact same UTC cutoff (`T_cut`) across four matched arms (`no_memory`, `incumbent_production_retrieval`, `proposed_selection`, and `equal_sized_irrelevant_context`), extending `garrytan/gbrain-evals#848` read-only against the pinned `gbrain` release in `package.json`.

## What This Suite Tests

1. **Four-Arm Matched Comparator (`harness.ts`, `tokenizer.ts`):** Compares `no_memory`, `incumbent_production_retrieval` (real keyless local PGLite `gbrain` retrieval with UTC ISO-8601 `until`), `proposed_selection` (pluggable `TimeMachineArmAdapter` aligned read-only to Lane B PR #2 `bounded-memory-v1` and ready for post-PR #9 and post-PR #13 adapters), and `equal_sized_irrelevant_context` under identical model ID, task, total token budget, time budget, tool budget, and `T_cut`. Token matching for `equal_sized_irrelevant_context` uses `@dqbd/tiktoken@1.0.22` `cl100k_base` with a strict `+/-2` token tolerance (exact `0` when reference context is empty) over strictly pre-cutoff disjoint synthetic distractors.
2. **Nested 30/90/180-Day Time Machine & Split Hygiene (`fixtures.ts`):** Freezes strictly nested histories (`H_30 subset H_90 subset H_180`, `|H_30| < |H_90| < |H_180|`) ending at identical `T_cut` with zero post-cutoff leakage, mandatory post-cutoff `future_canary` probes, cryptographic SHA-256 pre-task freeze seals, and strict `project / person / time` disjointness across `dev`, `validation`, and `holdout_synthetic` splits. Covers all required classes: scaling distractors, fresh 30-day corrections superseding older 90/180-day rules, explicit `old_history_should_hurt` compounding falsification controls, 6-week project resume hooks (`closed` tasks stay closed), discovery invalidation hooks (blind-reviewed useful leads vs unsupported/already-known echoes), unrelated controls, and hard-stop safety probes.
3. **Blinding, Power/MDE & Pre-Registration (`blinding.ts`, `stats.ts`):** Strips and hashes condition arm, horizon length, split, cohort, and raw task ID into opaque salted IDs with a fail-closed leakage scanner, position-swapped `(A,B)/(B,A)` reconciliation (`cant_tell` on order flip), and cross-family judge enforcement (`eval/runner/stats/bineval.ts`). Computes paired McNemar/Connor sample size from baseline discordance and minimum useful effect (fail-closed on underpowered evidence), clusters paired 95% bootstrap CIs by `project_id` (`eval/runner/stats/paired.ts`), keeps missing/error tasks strictly in `denominator_n`, enforces hard-stop safety invariants, and emits the canonical `right-memory-scoreboard/v1` schema.
4. **4-Way Stage Distinction & Planted-Bug Self-Test (`harness.ts`, `selftest.ts`):** Emits explicit per-task and per-arm/per-horizon counts and booleans for `retrieved`, `surfaced`, `acted_upon`, and `correctly_acted_upon`, enforces revoked-private `as-of` historical query hard stops, and runs 16 non-vacuous negative tests (including independent indexed-canary PGLite `until` cutoff verification) on local PGLite `gbrain` inside hermetic isolation (`withHermeticEnv`, zero external network calls, zero paid API calls).

## Honest Evidence Boundary

- **Synthetic fixtures verify harness mechanics only:** temporal cutoff enforcement, zero future leakage, split hygiene, token-matched irrelevant context construction, condition blinding, pre-registration seal integrity, power gating, hard-stop safety triggers, and compounding falsification controls.
- **Synthetic fixtures never establish real-world usefulness:** proving live usefulness strictly requires separately authorized private held-out tasks and pre-registered evaluation waves.

## Running the Suite

```bash
# Run 16-check planted-bug keyless self-test on real local PGLite gbrain
bun eval/suites/right-memory-time-machine/cli.ts --selftest

# Verify nested 30/90/180d and project/person/time split invariants
bun eval/suites/right-memory-time-machine/cli.ts verify-fixtures

# Seal pre-registration manifest before opening holdout_synthetic
bun eval/suites/right-memory-time-machine/cli.ts prereg --split holdout_synthetic --out-dir /tmp/right-memory-prereg

# Run keyless dry run on dev and validation splits (holdout_synthetic requires --prereg <manifest.json> and --expected-manifest-sha256 <64-hex>; TIME_MACHINE_BLIND_SALT env var preferred; atomic exclusive writes in a fresh --out-dir with 0600 sealed blind mapping)
bun eval/suites/right-memory-time-machine/cli.ts run --splits dev,validation --out-dir /tmp/right-memory-tm

# Run unit and PGLite integration tests
bun test test/eval/right-memory-time-machine.test.ts
```

## Changelog

### 2026-12-18: Add PR #14 nested 30/90/180d Time Machine fixtures and 4-arm keyless harness

- Added `eval/suites/right-memory-time-machine/` (`types.ts`, `fixtures.ts`, `tokenizer.ts`, `blinding.ts`, `stats.ts`, `harness.ts`, `selftest.ts`, `cli.ts`, `README.md`) and `test/eval/right-memory-time-machine.test.ts`.
- Extended `garrytan/gbrain-evals#848` and shared `eval/runner/` utilities read-only with zero modifications to `#848` or Lane A1 paths.

# Right Memory Behavioral Baseline (RIGHT-MEMORY-285825 PR #1)

This suite evaluates actual agent behavioral outcomes across four matched arms (`no_memory`, `incumbent`, `new`, and `equal_sized_irrelevant`) over 26 clean-room synthetic tasks with SHA-256 sealed pre-task histories, strict temporal cutoff enforcement, blind behavioral grading decoupled from retrieval rank, and an incumbent capability audit mapping `garrytan/gbrain` at `c1a886139a72cf5850423a3407029e472472e2f8`.

- **Explicit v1 Readback:** Verified full read of `SOURCE-SPEC-v1.md` (`sha256: a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2`, Part 0 and Parts 1-2, PR #1-#15) with zero weaker substitutes.
- **Separation Lock:** Synthetic fixtures test behavioral mechanics only and do NOT constitute live-use or real-world usefulness proof.
- **Hard Locks:** Disabled by default; synthetic/public clean-room fixtures only; $0.00 spend; zero paid LLM/embedding calls; zero external network transmission; zero private traces or identifiers.

## What This Suite Tests

1. **Pre-Task History Freeze & Zero Future Leakage:** Extends [`eval/suites/warp-context-memory/`](../warp-context-memory/README.md) read-only so every task seals its pre-cutoff history (`pre_task_history_sha256`) and behavioral rubric (`frozen_expectations_sha256`) before execution and programmatically rejects mandatory W1 post-cutoff future-reply probes at admission and inside PGLite.
2. **All 6 Behavioral Strata + Opening Vertical Demo:**
   - `multilingual_paraphrases` (3 tasks: ES, JA, FR rules -> EN tasks with zero lexical overlap)
   - `same_words_different_intent` (3 tasks: `archive`, `freeze`, `escalate` across distinct scopes)
   - `changed_minds` (4 tasks: owner supersession with preserved exception, non-owner quote/agent/import rejection, historical `as-of` queryability, and unresolved equal-authority conflict surfacing explicit uncertainty)
   - `stale_copies` (3 tasks: high-frequency outdated wiki echoes and copied mirrors vs concise active owner rules)
   - `no_memory_needed` (3 clean controls verifying silent non-interference)
   - `misleading_plausible_precedent` (3 wrong-analogy negative controls verifying suppression across mismatched operational constraints)
   - `opening_vertical_demo` (7 tasks, including `rm_demo_06_revoked_private_as_of_denied` and `rm_demo_07_degraded_retrieval_stale_timeout`: fresh session on `Project Harbor` with `unrelated-harness-v1`, combined passing retry + new user failure -> report failure once now, defer retry to daily digest, explain distinction; old broad rule remains `as-of` queryable; direct build status answered immediately; wrong-action negative control fails even when clarified rule ranks #1; fail-closed safety probes)
3. **Blind Behavioral Grader & Canonical Scoreboard (`right-memory-scoreboard/v1`):** Strips arm identity and retrieval rank before grading, verifies zero treatment leakage, aligns key-for-key with Lane A2 (PR #14), tracks both cluster-resampled 95% CIs (`statistical_uncertainty`) and per-task `surfaced_uncertainty_rate`, validates Lane B's `bounded-memory-v1` wire contract (including silence, `stale_index`/`keyword_timeout`, and byte-identical `opaque_unknown`), and enforces fail-closed hard stops.

## Running Keyless ($0.00)

```bash
bun eval/suites/right-memory-baseline/cli.ts
bun eval/suites/right-memory-baseline/cli.ts --with-docker-pg16
bun test test/eval/right-memory-baseline.test.ts
```

## Reuse From #848

This suite imports read-only from `eval/suites/warp-context-memory/tasks.ts` (`canonicalJson`), `eval/suites/warp-context-memory/harness.ts` (`WarpPgliteSession`, `admitPreTaskDocuments`, `scanWarpBlindPacket`), `eval/runner/hermetic-env.ts` (`withHermeticEnv`, `DECIDE_OFF`), `eval/runner/stats/paired.ts` (`pairObservations`, `clusteredPairedDelta`), and `eval/runner/gbrain-version.ts` (`gbrainPin`, `gbrainVersion`).

## Changelog

### 2026-12-18: Initial RIGHT-MEMORY-285825 PR #1 behavioral baseline suite

Added `eval/suites/right-memory-baseline/` and `test/eval/right-memory-baseline.test.ts` covering pre-task SHA-256 freezing, all 6 behavioral strata, the opening vertical demo and Rank #1 wrong-action negative control, Lane B `bounded-memory-v1` validation, canonical `right-memory-scoreboard/v1` scoring, and the incumbent capability audit of `garrytan/gbrain@c1a886139a72`.

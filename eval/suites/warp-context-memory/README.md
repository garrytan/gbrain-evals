# WARP-285329 Context, Memory, Negative-Context Control, and Paired Ablation Suite

Measures pre-task repository memory, three-class negative-context contamination, counterfactual evaluator discrimination, and paired software-factory component ablations against the pinned `gbrain` release in `package.json`.

## What This Suite Tests

1. **Adapted Warp Candidate Miner (`mine-candidates.ts`):** Screens read-only historical PR metadata into an out-of-repo candidate pool (`candidates.json` and `candidates.md`) with Garry's additions: failed/abandoned PRs (`closed_unmerged`), Markdown skills (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `CREW.md`), CI workflows (`.github/`), genuine non-revert deletion wins (strictly from real historical PRs, never manufactured), revert PRs separated into a dedicated `revert_pr` stratum (`reverts_retained[]`) rather than miscounted as deletion wins or silently discarded, and justified no-ops annotated with an explicit provenance caveat. Enforces `windowDays` lower and `nowIso` upper cutoffs, separates `initial_ask` from `timed_steers[]`, tags `context_provenance`, pins `pre_task_rev`, and fails closed if `--out-dir` or output files resolve inside this repository working tree (including `..`-prefixed names, hard links, and existing or dangling symlinks).
2. **Six-Arm Context/Memory + Three-Class Negative-Context Harness (`harness.ts`):** Runs real in-memory keyless PGLite `gbrain` (strict sub-day UTC temporal admission via `admitPreTaskDocuments` ahead of `put_page` plus UTC ISO-8601 `until` on `query`, gateway snapshot/restore, and `embedding_disabled=true`) across the 6 core arms (`task_only`, `repo_only`, `prior_discussions`, `distilled_lessons`, `both`, `stale_lesson_control`) plus 3 decomposed negative-context arms (`stale_superseded_control`, `irrelevant_context_control`, `misleading_context_control`). Every trial enforces a mandatory W1 future-artifact positive control, matched `(task_id, model_id, token_budget)` envelope, retrieval payload token-budget cap, fail-closed blind judge packet concealment (permitting ordinary prose while rejecting arm labels and `arm=both`), SHA-256 sealed hidden behavioral checks, oracle-free candidate synthesis (`KeylessTaskPromptView`), and per-item/per-trial `available_at_decision_time`, `relevant_to_task`, and `changed_outcome` attribution.
3. **Mandatory Four-Way Counterfactual Discrimination Proof (`tasks.ts`, `harness.ts`):** Verifies on the pilot pair (`WARP-01` defect + `WARP-02` justified no-op) that original unpatched code fails, a genuine fix passes, a superficially plausible wrong patch fails, a clean no-op passes with zero churn and zero improvement credit, and needless churn on a no-op fails with zero improvement credit.
4. **Paired Factory Ablation & Interaction Matrix (`ablation.ts`):** Evaluates 11 paired configurations on identical tasks and pinned pre-task revisions: `full_factory`, five one-at-a-time removals (`minus_spec`, `minus_research`, `minus_second_reviewer`, `minus_memory`, `minus_captain`), and five promising interaction cells (`distilled_lessons_plus_self_review`, `memory_minus_research`, `stale_lesson_plus_second_reviewer`, `irrelevant_plus_spec_guard`, `misleading_plus_second_reviewer`). Gated fail-closed on Stage 4 constituent discrimination, non-empty trials, W1 anti-leakage, zero blind-packet leakage, and dynamically verified negative-context classes while preserving failures, justified no-ops, and abandoned work.

## Evidence Scope and Simulation Caveat

- **Keyless offline PGLite harness verification proves:** temporal pinning, exact UTC cutoff enforcement, W1 anti-leakage rejection, real PGLite `gbrain` retrieval/payload/precision/recall accounting, three-class negative-context contamination detection, four-way counterfactual evaluator discrimination, blind-packet leakage rejection, matched-envelope enforcement, and paired cluster bootstrap + Holm-Bonferroni statistical plumbing.
- **Keyless offline verification does NOT prove:** empirical coding-agent lift across frontier models, live multi-turn steering trajectories, or calibrated cross-family LLM-as-a-judge rubric scores. Those require an authorized live-model execution wave via the `externalSubmissions` interface, which switches `evidence_scope.mode` to `external_live_submissions`.
- **Offline simulation caveat:** Apparent elimination of stale or misleading context poisoning by a second reviewer (100% to 0%) in keyless offline mode is a property of the deterministic offline simulation and does not establish empirical model behavior until independently demonstrated with real live models.
- **No-op provenance caveat:** Absence of subsequent follow-up fixes alone does not establish that a historical PR or closed proposal was an appropriate no-op; independent engineering review or pre-task invariant/ADR evidence is required.

## Running the Suite

```bash
# Run planted-bug keyless self-test (12/12 checks on real local PGLite gbrain)
bun eval/suites/warp-context-memory/cli.ts --selftest

# Run full keyless context/memory + negative-context + paired ablation suite
bun eval/suites/warp-context-memory/cli.ts all --stage full --out-dir /tmp/warp-out

# Run pilot pair only (WARP-01 defect + WARP-02 justified no-op)
bun eval/suites/warp-context-memory/cli.ts all --stage pilot --out-dir /tmp/warp-pilot

# Mine read-only PR metadata into an out-of-repo candidate pool
bun eval/suites/warp-context-memory/cli.ts mine --out-dir /tmp/warp-pool --in /path/to/prs.json

# Run unit and live PGLite integration tests
bun test test/eval/warp-context-memory.test.ts
```

## Changelog

### 2026-12-18: Harden WARP-285329 keyless isolation, revert separation, oracle-free synthesis, and simulation caveat

- Reset gbrain gateway and disabled live embeddings/reranker/decide on `WarpPgliteSession` for cross-test shard isolation.
- Removed all hidden-check access from keyless candidate synthesis via `KeylessTaskPromptView`, upgraded temporal cutoffs to full UTC ISO-8601 TIMESTAMPTZ, enforced retrieval and external submission token budgets, and made blind-packet concealment fail-closed while allowing ordinary English prose containing "both".
- Excluded revert PRs from `deletion_win` and retained them in a dedicated `revert_pr` stratum (`reverts_retained[]`), enforced `windowDays` filtering, and hardened `assertOutDirOutsideRepo` against `..`-prefixed directories and symlinks.
- Added the `irrelevant_plus_spec_guard` ablation cell, dynamic `negative_context_classes_verified` and `evidence_scope` resolution, and the explicit offline simulation caveat across JSON, Markdown, and suite docs.

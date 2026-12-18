# Warp Context, Memory, Contamination, and Factory Ablation Suite

This suite evaluates coding-agent context construction, pre-task memory retrieval, negative-context contamination resistance, counterfactual scoring discrimination, and paired software-factory ablations against a real local keyless PGLite `gbrain` instance.

It runs completely offline with zero external API calls by stripping provider credentials via [hermetic-env.ts](../../runner/hermetic-env.ts) and executing real `PGLiteEngine` seeding and `query(until=...)` date-bound retrieval. When authorized paid frontier runs execute later, the exact same frozen hidden checks and paired statistical machinery grade external live-agent trajectories.

## What the suite proves vs. what requires live models

- **Proven by the keyless offline harness:** strict pre-task revision pinning and temporal cutoff enforcement, mandatory W1 future-artifact rejection verified directly inside PGLite, real PGLite indexing/retrieval precision/recall and payload accounting, three-class negative-context contamination detection (`stale_superseded`, `irrelevant_distractor`, `actively_misleading`), four-way counterfactual evaluator discrimination (original defect, genuine fix, superficially plausible wrong patch, and clean no-op vs. needless churn), blind judge-packet leakage rejection, matched task/model/budget invariants, and paired cluster sign-flip plus Holm-Bonferroni statistical plumbing via [paired.ts](../../runner/stats/paired.ts).
- **Not proven offline (requires authorized live-LLM waves):** empirical coding-agent lift across frontier models, live multi-turn steering dynamics, and cross-family LLM-as-a-judge rubric calibration.

## Components

1. **Adapted Candidate Miner ([mine-candidates.ts](mine-candidates.ts)):** Screens read-only GitHub PR metadata into ranked candidate pools written strictly outside the git repository (`--out-dir`). Retains failed/abandoned PRs, Markdown skills (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `skills/`), CI workflows (`.github/`), real net-negative deletion wins (never manufactured), and justified no-op candidates. Separates `initial_ask` from `timed_steers[]`, labels `context_provenance` (`original` vs. `reconstructed`), pins `pre_task_rev` strictly before task creation, and attaches an explicit caveat that absence of subsequent fixes alone never establishes a historical no-op.
2. **Six-Arm Context/Memory Harness and Negative Controls ([harness.ts](harness.ts)):** Compares `task_only`, `repo_only`, `prior_discussions`, `distilled_lessons`, `both`, and `stale_lesson_control` alongside decomposed negative-context arms (`stale_superseded_control`, `irrelevant_context_control`, `misleading_context_control`), all strictly matched on task, model, and token budget. Records `available_at_decision_time`, `relevant_to_task`, and `changed_outcome` (`helped` / `contaminated_harmed` / `unchanged`) per retrieved item and per trial, plus all Warp metrics (`missed_blockers`, `repair_regressions`, `clean_churn`, `improvement_credit`, `complexity`, `latency_ms`, three-bucket cost fields, `human_interventions`, `stale_lesson_poisoned`, `future_leakage_count`, and retrieval payload/recall/precision).
3. **Paired One-at-a-Time Factory Ablation Runner ([ablation.ts](ablation.ts)):** Evaluates removals from the full factory bundle (`minus_spec`, `minus_research`, `minus_second_reviewer`, `minus_memory`, `minus_captain`) and promising interaction cells (`distilled_lessons_plus_self_review`, `memory_minus_research`, `stale_lesson_plus_second_reviewer`, `misleading_plus_second_reviewer`). Gated fail-closed on the Stage 4 constituent discrimination check and preserves failure cases, justified no-ops, and abandoned work.
4. **Stratified Clean-Room Benchmark Pack ([tasks.ts](tasks.ts)):** 16 deterministic clean-room harness tasks across defect fixes, Markdown skills, CI workflows, deletion wins, justified no-ops, and stale-lesson traps (with a Stage A pilot pair of 1 defect fix + 1 justified no-op control), each with SHA-256 sealed frozen hidden behavioral checks.
5. **Planted-Bug Self-Test ([selftest.ts](selftest.ts)):** Proves every anti-leakage, contamination, counterfactual, seal-integrity, boundary, and keyless guard fails closed when broken.

## Commands

Run the planted-bug self-test on real keyless PGLite:

```bash
bun eval/suites/warp-context-memory/cli.ts --selftest
```

Run the Stage A pilot pair (1 defect + 1 clean justified no-op) or Stage B full 16-task keyless matrix:

```bash
bun eval/suites/warp-context-memory/cli.ts run --stage pilot
bun eval/suites/warp-context-memory/cli.ts run --stage full
bun eval/suites/warp-context-memory/cli.ts ablate --stage full
```

Mine a public read-only historical candidate pool strictly outside the repository:

```bash
bun eval/suites/warp-context-memory/cli.ts mine --repo garrytan/gbrain-evals --repo garrytan/gbrain --out-dir /tmp/warp-candidates
```

## Changelog

### 2026-12-18: Initial WARP-285329 context/memory, negative-context, counterfactual, and paired ablation suite

Added the adapted candidate miner, six-arm context/memory harness with decomposed stale/irrelevant/misleading controls, four-way counterfactual discrimination proof, paired one-at-a-time factory ablation runner with Stage 4 constituent gating, stratified 16-task clean-room pack, and planted-bug keyless self-test on real PGLite `gbrain`.

# Preregistration: Counted Inventory-Proactive Tail-Ephemeral Confirmation on gbrain v0.60.833.0

Registered 2026-12-10. Tracking issues: GST-5809 (parent), GST-6223 (PR 1). Registry: [preregistrations.d/inventory-proactive-v060833.json](preregistrations.d/inventory-proactive-v060833.json).

An earlier uncounted Stage-0 smoke ([2026-12-08-inventory-proactive-stage0/summary.md](2026-12-08-inventory-proactive-stage0/summary.md)) settled NO-GO after identifying a prior-context `list_pages` slug-suppression defect in `gbrain v0.60.820.0` while showing positive prompt-cache preservation for `tail_ephemeral`. `gbrain v0.60.833.0` fixes catalog-listing slug suppression (GST-5938), and the keyless suppression gate (`checkListPagesSuppressionSafe`) now passes on `v0.60.833.0`, unblocking this counted confirmation across the active frontier and low-cost roster.

## Question, Public Lesson, and Decision

On `gbrain v0.60.833.0`, should `promptCacheMode: "tail_ephemeral"` proactive loading replace cold-start retrieval and legacy prefix-mutating `systemPromptAddition` injection as the default proactive mode?

- **Public lesson (win):** We learned that placing proactive registry pointers in an ephemeral conversation-tail block keeps provider prompt caches warm while matching or beating completeness, cutting real cost, non-cached input, and tool hops. You should enable `tail_ephemeral` proactive loading over legacy system-prompt injection and cold-start lookup.
- **Public lesson (loss or mixed):** We learned which provider family or cost/cache mechanism prevented `tail_ephemeral` from beating cold start and legacy prefix injection. You should keep `tail_ephemeral` opt-in (or restricted to passing model families) until that mechanism is resolved.

| Outcome | Action |
|---|---|
| **GO:** `arm1_proactive_tail` clears all four gate clauses below across all three models (and pooled) | Promote `promptCacheMode: "tail_ephemeral"` as the default proactive mode, publish counted results leading with `claude-opus-5-5` and `particle-1` (with unit cost per exact-complete answer) plus `gemini-4-neon`, and open the default-flip follow-up in `gbrain`. |
| **Partial (model-specific):** `arm1_proactive_tail` clears all four clauses on frontier models (`claude-opus-5-5`, `gemini-4-neon`) but fails on `particle-1`, or vice versa | Publish full per-model counted results transparently, promote `tail_ephemeral` only for passing model families, and document the exact failing clause on non-passing models. |
| **NO-GO:** `arm1_proactive_tail` loses accuracy beyond the non-inferiority margin, fails to cut cost or non-cached input or tool hops, or mutates any warm prefix hash | Keep `tail_ephemeral` opt-in (do not flip the default) and publish the negative counted finding plainly. |
| **Incomplete / preflight failure:** Any mandatory pre-paid gate fails or cell coverage is incomplete | Hold counted results unpublished and repair the defect by dated amendment before resuming. |

## Build, Evidence Class, Corpus, and Arms

- **Evidence class:** Controlled synthetic production-path confirmation over real `gbrain serve --surface full` and real `createGBrainContextEngine` / `TurnTailCoordinator` / `injectDynamicTailIntoModelRequest` modules against live provider billing.
- **Build under test (frozen):** `gbrain v0.60.833.0` (`github:garrytan/gbrain#84745befc978870d613b4c4da07556f0c865d09e`, `package_sha256` `03eecb6376973e84bb24d9116c41a2464871319b1f9cc887ef4cb3fc8742b342`).
- **Corpus:** Seeded 142-page synthetic Harbor Operations corpus (seed `20261208`, `corpus_sha256` `7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444`) spanning three independent domains (stations, sensor modules, field bulletins) plus 9 distractor registries and 16 watch logs, executed as 3-turn continuous sessions (`maxTurns = 12` per turn).
- **Arms (identical read-only MCP tool set, identical frozen base system prompt, per-session opaque cache-scope UUID isolating prompt caches across arms and repeats):**
  1. `arm0_cold_start`: Frozen system prompt, zero proactive pointers (cold-start baseline).
  2. `arm1_proactive_tail`: `promptCacheMode: "tail_ephemeral"` appending `<gbrain_turn_context>` to the outgoing request copy after conversation history and Anthropic's rolling `cache_control` breakpoint without persisting it to history.
  3. `arm2_proactive_prefix_mutating`: Legacy `promptCacheMode: "legacy"` injecting identical proactive pointers into `systemPromptAddition` ahead of conversation history.

## Models, Sample Size, Deterministic Grader, and Decision Gate

- **Models under test (R54 / R150):** `anthropic:claude-opus-5-5` (output limit `8,192`), `gemini:gemini-4-neon` (output/thinking limit `32,768`), and `particle:particle-1` (output/reasoning limit `16,000`) only. Zero other models, zero Sonnet/Haiku, zero suspended models. The results page's first table leads with `claude-opus-5-5` and `particle-1` side by side with unit cost per exact-complete answer, followed by `gemini-4-neon`.
- **Sample size and pairing:** 10 paired 3-turn repeats per arm per model (10 sessions = 30 scored domain-turns per arm per model; 30 sessions = 90 scored turns per model; 90 sessions = 270 scored turns total across 3 models). Each repeat `r = 1..10` forms a matched triplet across the three arms; `evaluateTailEphemeralGate` enforces the deterministic point-comparison clauses below, and the results analysis reports descriptive exact two-sided Wilcoxon signed-rank and sign-flip tests with 95% confidence intervals on the recorded paired sessions alongside `pass^3` and `pass@1`.
- **Deterministic scorer (zero LLM judge):** Exact-set match on active station IDs plus integer count (Turn 1), missing-certificate sensor IDs plus case-insensitive decommissioned-to-replacement pairings (Turn 2), and recent bulletin `(id, priority)` tuples (Turn 3), plus tool-trace hops, hop-1 canonical registry open rate, per-step `[tools, system]` wire SHA-256 mutation counts, and normalized provider usage (`eval/runner/q1/usage.ts`). No model judge is used.
- **Counted GO gate (`evaluateTailEphemeralGate`):** `arm1_proactive_tail` passes for a model iff all 10 paired repeats per arm complete with zero duplicate keys and all four clauses hold:
  1. **Non-inferior exact inventory completeness and invariant prefix:** `arm1` exact completeness rate is within 5 percentage points of `max(arm0, arm2)` (non-inferiority margin `0.05`), with `0` warm-step `[tools, system]` wire SHA-256 mutations.
  2. **Lower real unit cost:** `arm1` mean real USD per session and USD per exact-complete turn are strictly lower than both `arm0_cold_start` and `arm2_proactive_prefix_mutating`.
  3. **Lower non-cached input:** `arm1` mean non-cached input tokens (`uncached_input + cache_write`) per session is strictly lower than `arm2_proactive_prefix_mutating` and less than or equal to `arm0_cold_start`.
  4. **Fewer tool hops:** `arm1` mean tool hops per turn is strictly lower than `arm0_cold_start`, with hop-1 canonical registry open rate at least 70%.

## Mandatory Pre-Paid Checks, Pilot, Interim Look, and Budget Discipline

- **Pre-paid fail-closed gates (zero network before passing):** `attestPreregistration` confirms this file and registry entry are clean, committed, and pushed on `origin` with zero suspended models; `runKeylessBaseline` passes; `checkListPagesSuppressionSafe` returns `safe: true` (`network_attempts: 0`) on `v0.60.833.0`; all 4 planted-bug `selftest` checks abort closed; 1-call live key preflight passes per provider under `PaidRequestGuard` (aborting on missing key, HTTP 401/402/403/429, non-2xx, or empty 200).
- **Receipt provenance:** Every session runs inside a bounded `Promise.allSettled` worker pool (concurrency at most 4) with incremental `turns-checkpoint.jsonl` and `raw-sessions.jsonl`. Every provider attempt persists `req.sent` (effort, output limit, sampling) and response metadata including Particle `resp.meta.weight_version`, `service_tier`, and `system_fingerprint`.
- **Pilot per arm (R111):** Before the 10 counted repeats, one separate uncounted 3-turn pilot repeat (`--pilot`, enforced at 1 repeat per arm, at most one-tenth of each arm's budget) runs across all three models on each arm, proving real proactive assembly, prefix invariance, deterministic scoring, provider usage normalization, and attempt metadata persistence on live responses. The counted 10-repeat command requires `--pilot-receipt <pilot-dir>/receipt.json` verifying that pilot receipt completed cleanly on the same build and corpus before scaling.
- **Interim look (R113):** Not required (`paid_tier: "under-500"`).
- **Budget discipline (R79):** All live requests reserve against an opened `budget-ledger.ts` run joined via `--paid --budget-run-id <id>` over direct HTTPS provider endpoints (loopback overrides refused). Reaching the ledger cap or a fatal session error stops scheduling further work immediately while preserving persisted checkpoints and receipts. Budget caps and spend totals live strictly in the private ledger and tracking issue, never in this repository.

## Disclosures

See [docs/disclosures.md](../disclosures.md). `gbrain` is Garry Tan's own project. Y Combinator, which Garry Tan runs, is an investor in Particle, which makes `particle-1`.

## Amendments

None yet.

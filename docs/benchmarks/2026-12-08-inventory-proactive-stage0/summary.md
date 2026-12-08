# Inventory-Completeness and Tail-Ephemeral Proactive Loading: Uncounted Stage-0 Smoke

> **Uncounted Stage-0 quick look.** This bounded smoke tests the hardened Harbor Operations inventory harness against pinned `gbrain v0.60.820.0` on `anthropic:claude-opus-5-5`. As an uncounted quick look, this summary publishes no trial rates, percentages, or dollar figures; the uncounted machine-readable diagnostics archive lives in [receipt-public.json](./receipt-public.json) (`publishable: false`, `uncounted_stage0_smoke: true`).

## Takeaways

- **Verdict: NO-GO.** Do not launch a counted multi-model frontier run on the current Harbor Operations fixture and harness as configured. We learned two distinct blocking failure modes plus one strong positive cache-preservation signal, and stopped immediately after the live abort without retrying in place.
- **We learned that cold-start `anthropic:claude-opus-5-5` hits full completeness on every completed turn, breaching the three-quarters ceiling gate.** Unguided `search` queries containing registry wording return a chunk of the canonical registry with its slug visible, and `list_pages` sorted by slug with a wide limit surfaces all twelve `reference/` registries in a single listing. You should remove registry-slug giveaways from default search and slug-sorted catalog listings before expecting measurable cold-start headroom on frontier models.
- **We learned that `gbrain`'s prior-context slug suppression suppresses a subsequent turn's proactive pointer whenever an earlier turn ran a broad `list_pages` listing.** On the second repeat of the legacy prefix-mutating control arm, the model called `list_pages` sorted by slug near the end of turn one; because that JSON output remained in recent conversation history at the start of turn two and mentioned the next domain's registry slug, `gbrain`'s slug-only suppression withheld the proactive pointer even though the page had never been opened with `get_page`, tripping the runner's step-zero pointer delivery guard and aborting the run cleanly before issuing any turn-two model request. You should tighten `gbrain`'s prior-context suppression to ignore directory listings (or treat only opened pages as already in context) and separate expected suppression from IPC failure in the runner.
- **We learned that `tail_ephemeral` prompt-cache isolation works cleanly on live Anthropic billing.** Per-session tool and system scoping eliminated cross-arm and cross-repeat first-step cache bleed across every session. Within every completed `tail_ephemeral` session, the tool and system prefix hash never mutated, the model opened the pointed canonical registry on hop one of every turn, exact-set completeness matched the legacy control without loss, real provider non-cached input tokens on matched complete repeats dropped sharply relative to legacy `systemPromptAddition` mutation with higher cache-read share than legacy, and the agent required fewer tool hops and lower non-cached input than cold start.

Settled call: **NO-GO** on the current Harbor Operations Stage-0 slice. Fix the cold-start registry discovery ceiling and prior-context `list_pages` slug suppression before opening a follow-up Stage-0 check or counted frontier wave.

## Configuration

- **Harness and fixture:** `inventory-proactive` (`gbrain-evals/inventory-proactive/v1`, synthetic Harbor Operations corpus SHA-256 `7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444`)
- **Scorer:** Deterministic exact-set, pairing, tool-trace, and wire prefix-hash scorer (zero LLM judge)
- **gbrain build:** `0.60.820.0` (`github:garrytan/gbrain#235b12cc36c6378eb80ef980d76ede2634759c79`)
- **Subject model:** `anthropic:claude-opus-5-5` only (zero other model providers, zero cloud runner VMs)
- **Attested runner commit:** `c26dc5d17e549897115742b18b8062ae2506db20` (clean worktree, source tree SHA-256 `39fb08163199f993bdebac9bd276093289c72bc1ad8b84c1f0b94e602e8ba4ff`)
- **Uncounted evidence archive:** [receipt-public.json](./receipt-public.json) (SHA-256 `c19c165e5da4ed0f803fa3cc0f9fb88686ff8edd772f0d7678ac34b24c92775d`, `publishable: false`, `uncounted_stage0_smoke: true`, raw receipt SHA-256 `78b14147416f830ff3207cd16e414b6ccf0c84d7713518a31360f0abc00ee622`)

## Pre-Live Gates

- **Keyless deterministic baseline and planted-bug selftest on attested Commit 1:** PASS with zero network attempts, full proactive pointer precision and recall on clean transcripts, zero prefix hash mutations on `tail_ephemeral`, observed prefix mutations on legacy `systemPromptAddition`, and clean fail-closed aborts on all four planted defects.
- **One-call live key and quota preflight:** PASS directly against `anthropic:claude-opus-5-5` under the budget ledger.

## Observed Mechanisms

- **Cold-start ceiling breach (Arm 0):** On both repeats, cold-start Opus quickly located each domain's canonical registry either through a search hit returning a registry chunk and its slug or via a slug-sorted `list_pages` call that returned every `reference/` registry slug in one batch, achieving full exact-set completeness across every completed turn (including standalone zero-history first turns). While cold-start required substantially more tool hops and non-cached input tokens than `tail_ephemeral`, its completeness left no headroom under the three-quarters Stage-0 ceiling gate.
- **Prior-context `list_pages` slug suppression abort (Arm 2, second repeat, turn two):** Keyless replay against pinned `gbrain v0.60.820.0` confirmed that removing the single `list_pages` JSON message from the turn-one transcript immediately restores the full turn-two `reference/calibration-ledger` proactive pointer block, whereas keeping that directory listing suppresses the pointer completely. On the first repeat of Arm 2, an extra verification search after `list_pages` pushed the listing outside the recent-context suppression window; on the second repeat, `list_pages` was the final tool call before submission, so it stayed inside the window and triggered suppression.
- **Partial-receipt finalization crash and partial-session gate handling fixed in follow-up commits:** When the abort halted the run with fewer than three completed repeats, `summarizeArm` called unbiased `pass^3` without checking whether every task had at least three trials, throwing before the error receipt could flush to disk. All completed turns were preserved intact in the incremental turn checkpoint and raw session log; the receipt committed here was finalized deterministically from those saved artifacts without retrying any paid call. `summarizeArm` now returns `null` for both `pass^3` metrics when fewer than three trials completed and averages `mean_non_cached_input_per_session` over complete three-turn sessions only, while `evaluateStage0Gates` requires all planned sessions to finish and computes the tail-versus-legacy non-cached input reduction strictly over matched complete repeats while keeping partial aborted sessions for diagnosis.
- **Real Anthropic prompt-cache preservation (Arm 1 vs Arm 2):** Per-session opaque scoping in both the `submit_answer` tool description and the frozen base system prompt produced zero first-step cache reads on every session across all arms and repeats. Inside every `tail_ephemeral` session, the wire prefix hash remained invariant across all turns and tool hops, preserving high provider cache reads across turn shifts, whereas legacy `systemPromptAddition` mutated the prefix on turn transitions and post-`get_page` suppression and rewrote the conversation prefix repeatedly.

## Required Changes Before Any Follow-Up Stage

1. **Restore cold-start headroom in the corpus and task design:** Eliminate registry-slug leakage from unguided search snippets and slug-sorted directory listings, or shift the baseline ceiling task so cold-start retrieval without proactive pointers cannot reliably achieve full completeness on frontier models.
2. **Fix prior-context suppression for directory listings:** Update `gbrain`'s slug-only suppression so a slug appearing only inside a catalog listing (`list_pages` / `find_pages`) does not suppress proactive delivery of an unopened page, and distinguish valid suppression from IPC transport failure in the harness guard.

## Disclosures

gbrain is Garry Tan's own project.

# Counted Confirmation: Tail-Ephemeral Proactive Loading on gbrain v0.60.833.0

**Note, December 24, 2026:** the agent saw 11 read tools picked from gbrain's full list, not the 9 an install with `gbrain setup claude-code` lists. So these results hold for this setup. The numbers are unchanged. [Every setup](../results-archive.md#which-gbrain-tools-the-agent-saw).

**Note, December 23, 2026:** the savings below were measured with keyword search only; with embeddings not measured yet. All three sides had embeddings off. With an embedding key gbrain also searches by meaning, and an agent without proactive loading may then find a page in fewer steps. So don't quote these savings as general. The numbers are unchanged.

Measured 2026-12-11 (registered 2026-12-10). Tracking issues: GST-5809 (parent), GST-6223 (PR 1), GST-6234 (PR 2). Preregistration: [2026-12-10-inventory-proactive-v060833-preregistration.md](2026-12-10-inventory-proactive-v060833-preregistration.md) (registry ID `2026-12-10-inventory-proactive-v060833`, preregistration commit `44f289e954b4ba5bc638008bbe4632a6e167f236`, runner commit `67ed605ce283973300b13bfa84c2d438e333185e`, `worktree_clean: true`).
Measured on pinned gbrain **`v0.60.833.0`** (commit `84745befc978870d613b4c4da07556f0c865d09e`, `package_sha256` `03eecb6376973e84bb24d9116c41a2464871319b1f9cc887ef4cb3fc8742b342`) across the 142-page synthetic Harbor Operations corpus (seed `20261208`, `corpus_sha256` `7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444`).
Public redacted counted receipt: [receipt-public.json](2026-12-10-inventory-proactive-v060833/receipt-public.json) (`publishable: true`, `verdict: "pass"`, `raw_receipt_sha256` `c05d6d0c7fa57e1468e802da4d83085c23afc008ab62e6ab0b32a28690bfa6a0`).

**Settled call: GO (unanimous across all three models and pooled).** `arm1_proactive_tail` (`promptCacheMode: "tail_ephemeral"`) clears all 12 `evaluateTailEphemeralGate` clauses on `anthropic:claude-opus-5-5`, `particle:particle-1`, `gemini:gemini-4-neon`, and the 30-triplet pooled comparison. Promote `promptCacheMode: "tail_ephemeral"` as the default proactive-loading mode over cold-start retrieval and legacy prefix-mutating `systemPromptAddition` injection, and open the default-flip follow-up in `gbrain`.

Every score below uses the deterministic zero-LLM grader (`eval/runner/inventory-proactive/scorer.ts`: exact-set match, integer count, replacement pairings, bulletin tuples, tool-trace hops, and per-step `[tools, system]` wire SHA-256 hashing). No LLM judge was used.

## Takeaways

- **We learned that placing proactive registry pointers in an ephemeral conversation-tail block (`tail_ephemeral`) keeps the `[tools, system]` wire prefix unchanged across every warm call while beating both cold-start lookup and legacy system-prompt injection on every tested model.** Across 90 counted 3-turn sessions (270 scored domain-turns, 0 errors, 0 unreconciled reservations), `arm1_proactive_tail` recorded **0 of 313** warm `[tools, system]` wire prefix mutations (vs **175 of 395** mutations on legacy `arm2_proactive_prefix_mutating`), cut non-cached input tokens by **50.3% pooled vs legacy** (`p = 0.00001`), and cut unit cost per exact-complete answer by **1.77x vs cold start and 2.25x vs legacy on Opus 5.5**, **1.44x and 1.60x on `particle-1`**, and **1.27x and 1.91x on Gemini 4 Neon**. **You should promote `promptCacheMode: "tail_ephemeral"` as the default proactive mode and retire prefix-mutating `systemPromptAddition` injection.**
- **We learned that proactive tail pointers drive 100.0% hop-1 canonical registry opens across all three models (90 of 90 turns), lifting `particle-1` accuracy while cutting tool hops on every model.** On `arm1_proactive_tail`, `claude-opus-5-5` and `gemini-4-neon` held **100.0%** exact inventory completeness (30/30 each; `pass^3 = 100.0%`) while reducing tool hops from `5.20` to `2.10`/turn on Opus (`p = 0.0059`) and `10.00` to `8.37`/turn on Neon (sign-flip `p = 0.0469`). `particle-1` improved from `90.0%` (`pass^3 = 72.2%`) on both baselines to **93.3%** (`pass^3 = 82.2%`) while dropping mean tool hops from `15.47` to `8.37`/turn. **You should keep proactive pointers lightweight and ephemeral so agents open canonical registries on hop 1 without busting KV caches.**
- **We learned that legacy prefix-mutating injection (`arm2_proactive_prefix_mutating`) is strictly worse than cold-start retrieval on real unit cost across every tested model.** Because mutating `systemPromptAddition` on turn shifts and post-`get_page` suppression invalidates provider KV prefixes mid-session, Arm 2 increased unit cost per exact-complete turn over cold start by **+27.2% on Opus 5.5**, **+50.6% on Gemini 4 Neon**, and **+11.0% on `particle-1`** despite fewer or comparable hops. **You should never inject per-turn dynamic proactive pointers ahead of conversation history.**

## Table 1: primary models, accuracy, and unit cost per exact-complete turn

All `90` counted sessions (`270` domain-turns across `3` models x `3` arms x `10` paired repeats) completed with `0` infra stops, `0` duplicate keys, `0` missing-usage turns, and `0` unreconciled ledger reservations. First rows pair the primary models `claude-opus-5-5` and `particle-1` per repository policy, followed by `gemini-4-neon` and the pooled 3-model summary.

| Model | `arm1_proactive_tail` exact (`pass^3`) | `arm0_cold_start` exact | `arm2_legacy` exact | Arm 1 warm prefix mutations | Arm 1 hop-1 opens (hops/turn vs Arm 0) | Arm 1 unit cost/exact (vs Arm 0 / vs Arm 2) | Gate |
|---|---:|---:|---:|---:|---:|---:|---|
| **`anthropic:claude-opus-5-5`** | **100.0%** (30/30; `100.0%`) | 100.0% (30/30) | 100.0% (30/30) | **0 / 82** | **100.0%** (2.10 vs 5.20) | **$0.0966** (**1.77x** / **2.25x** cheaper) | **GO** |
| **`particle:particle-1`** | **93.3%** (28/30; `82.2%`) | 90.0% (27/30) | 90.0% (27/30) | **0 / 131** | **100.0%** (8.37 vs 15.47) | **$0.0256** (**1.44x** / **1.60x** cheaper) | **GO** |
| `gemini:gemini-4-neon` | **100.0%** (30/30; `100.0%`) | 100.0% (30/30) | 100.0% (30/30) | **0 / 100** | **100.0%** (8.37 vs 10.00) | **$0.1924** (**1.27x** / **1.91x** cheaper) | **GO** |
| **Pooled (3 models, 90 sessions)** | **97.8%** (88/90; `93.6%`) | 96.7% (87/90) | 96.7% (87/90) | **0 / 313** | **100.0%** (6.28 vs 10.22) | **$0.1067** (**1.45x** / **2.01x** cheaper) | **GO** |

Primary-model gap on `arm1_proactive_tail`: `particle-1` scores **-6.7 pp** below `claude-opus-5-5` (`93.3%` vs `100.0%`, Newcombe 95% CI `-21.3` to `+5.7` pp; `pass^3` `82.2%` vs `100.0%`) at **3.78x lower** unit cost per exact-complete turn (`$0.0256` vs `$0.0966`). Both `claude-opus-5-5` and `gemini-4-neon` hit `100.0%` exact completeness on all three arms, with Opus `1.99x` cheaper per exact answer than Neon on Arm 1 (`$0.0966` vs `$0.1924`).

## Table 2: full three-arm metrics per model and pooled

| Model | Arm | Exact turns | Turn-1 exact | Session all-3 | `pass^3` (unbiased) | Hop-1 open | Mean hops/turn | Warm prefix muts | Non-cached input/sess | Cache-read share | Unit $/sess | Unit $/exact |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | `arm0_cold_start` | 30/30 (100.0%) | 100.0% | 100.0% | 100.0% | 40.0% | 5.20 | 0 / 134 | 66,651 | 89.7% | $0.5126 | $0.1709 |
| `claude-opus-5-5` | **`arm1_proactive_tail`** | **30/30 (100.0%)** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **2.10** | **0 / 82** | **41,337** | **82.9%** | **$0.2898** | **$0.0966** |
| `claude-opus-5-5` | `arm2_legacy` | 30/30 (100.0%) | 100.0% | 100.0% | 100.0% | 100.0% | 3.17 | 50 / 104 | 109,719 | 71.5% | $0.6522 | $0.2174 |
| `particle-1` | `arm0_cold_start` | 27/30 (90.0%) | 80.0% | 70.0% | 72.2% | 36.7% | 15.47 | 0 / 211 | 190,930 | 86.6% | $0.0994 | $0.0368 |
| `particle-1` | **`arm1_proactive_tail`** | **28/30 (93.3%)** | **80.0%** | **80.0%** | **82.2%** | **100.0%** | **8.37** | **0 / 131** | **185,054** | **68.3%** | **$0.0716** | **$0.0256** |
| `particle-1` | `arm2_legacy` | 27/30 (90.0%) | 80.0% | 70.0% | 72.2% | 86.7% | 13.83 | 70 / 191 | 297,689 | 72.0% | $0.1103 | $0.0409 |
| `gemini-4-neon` | `arm0_cold_start` | 30/30 (100.0%) | 100.0% | 100.0% | 100.0% | 66.7% | 10.00 | 0 / 106 | 153,426 | 84.3% | $0.7307 | $0.2436 |
| `gemini-4-neon` | **`arm1_proactive_tail`** | **30/30 (100.0%)** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **8.37** | **0 / 100** | **124,371** | **83.1%** | **$0.5773** | **$0.1924** |
| `gemini-4-neon` | `arm2_legacy` | 30/30 (100.0%) | 100.0% | 100.0% | 100.0% | 100.0% | 8.80 | 55 / 100 | 298,827 | 61.7% | $1.1008 | $0.3669 |
| **Pooled (N=30/arm)** | `arm0_cold_start` | 87/90 (96.7%) | 93.3% | 90.0% | 90.2% | 47.8% | 10.22 | 0 / 451 | 137,002 | 86.5% | $0.4476 | $0.1543 |
| **Pooled (N=30/arm)** | **`arm1_proactive_tail`** | **88/90 (97.8%)** | **93.3%** | **93.3%** | **93.6%** | **100.0%** | **6.28** | **0 / 313** | **116,921** | **77.5%** | **$0.3129** | **$0.1067** |
| **Pooled (N=30/arm)** | `arm2_legacy` | 87/90 (96.7%) | 93.3% | 90.0% | 90.2% | 95.6% | 8.60 | 175 / 395 | 235,411 | 68.3% | $0.6211 | $0.2142 |

Note on cache-read share vs non-cached input: `arm0_cold_start` shows a higher raw cache-read share on Opus (`89.7%` vs `82.9%`) and `particle-1` (`86.6%` vs `68.3%`) only because cold-start sessions run `2.5x` to `1.8x` more tool steps per turn, accumulating more repeated warm-step context reads while paying far more total non-cached input tokens (`66,651` vs `41,337` on Opus; `190,930` vs `185,054` on `particle-1`) and much higher real cost. Against matched proactive delivery (`arm2_legacy`), `arm1_proactive_tail` cuts non-cached input by **62.3% on Opus**, **58.4% on Gemini 4 Neon**, **37.8% on `particle-1`**, and **50.3% pooled**.

### `pass^3` consistency estimates and cluster-bootstrap 95% CIs

Computed directly from `docs/benchmarks/2026-12-10-inventory-proactive-v060833/receipt-public.json` with `summarizePassK` and `comparePassK` in [`eval/runner/stats/pass-k.ts`](../../eval/runner/stats/pass-k.ts) (clustering over the 3 domain-turns per model and pooling all 30 sessions per domain-turn for the pooled row, matching `scorer.ts`):

| Model | Arm | Unbiased `pass^3` (95% cluster-bootstrap CI) | Exact plug-in `pass^3` (95% CI) | Paired Arm 1 vs baseline delta (unbiased / exact plug-in, 95% CI) |
|---|---|---|---|---|
| `claude-opus-5-5` | All 3 arms | 100.0% [100.0%, 100.0%] | 100.0% [100.0%, 100.0%] | 0.0 pp [0.0, 0.0] / 0.0 pp [0.0, 0.0] |
| `gemini-4-neon` | All 3 arms | 100.0% [100.0%, 100.0%] | 100.0% [100.0%, 100.0%] | 0.0 pp [0.0, 0.0] / 0.0 pp [0.0, 0.0] |
| `particle-1` | `arm0_cold_start` | 72.2% [46.7%, 100.0%] | 74.7% [51.2%, 100.0%] | (baseline) |
| `particle-1` | **`arm1_proactive_tail`** | **82.2% [46.7%, 100.0%]** | **83.7% [51.2%, 100.0%]** | **+10.0 pp [0.0, +30.0] / +9.0 pp [0.0, +27.1]** (vs Arm 0 and Arm 2) |
| `particle-1` | `arm2_legacy` | 72.2% [46.7%, 100.0%] | 74.7% [51.2%, 100.0%] | (baseline) |
| **Pooled (30/arm)** | `arm0_cold_start` | 90.2% [80.7%, 100.0%] | 90.5% [81.3%, 100.0%] | (baseline) |
| **Pooled (30/arm)** | **`arm1_proactive_tail`** | **93.6% [80.7%, 100.0%]** | **93.8% [81.3%, 100.0%]** | **+3.3 pp [0.0, +10.0] / +3.2 pp [0.0, +9.7]** (vs Arm 0 and Arm 2) |
| **Pooled (30/arm)** | `arm2_legacy` | 90.2% [80.7%, 100.0%] | 90.5% [81.3%, 100.0%] | (baseline) |

Single-arm and paired CIs on `particle-1` are wide because each session spans 3 domain-turns (3 clusters) and both Arm 1 misses occurred on Turn 1 (`active_inventory`), while Turns 2 and 3 stayed at 10/10.

## Table 3: paired statistical analysis across matched repeats

Each repeat `r = 1..10` forms a matched triplet across all three arms. Per-model p-values are exact two-sided Wilcoxon signed-rank and exact `2^10 = 1,024` sign-flip permutation tests; pooled p-values use 100,000 deterministic sign-flip draws over all 30 matched triplets. Negative deltas mean `arm1_proactive_tail` is lower (better).

| Model (pairs) | Contrast | Unit cost/session delta (95% CI; Wilcoxon / sign-flip `p`) | Non-cached input/session delta (95% CI; Wilcoxon / sign-flip `p`) | Tool hops/turn delta (95% CI; Wilcoxon / sign-flip `p`) |
|---|---|---|---|---|
| `claude-opus-5-5` (10) | Arm 1 vs Arm 0 | **-$0.2227** (-$0.3232 to -$0.1222; `p = 0.0039` / `0.0039`) | **-25,314** (-35,847 to -14,781; `p = 0.0039` / `0.0039`) | **-3.10** (-4.48 to -1.72; `p = 0.0059` / `0.0059`) |
| `claude-opus-5-5` (10) | Arm 1 vs Arm 2 | **-$0.3623** (-$0.4439 to -$0.2808; `p = 0.0020` / `0.0020`) | **-68,382** (-79,942 to -56,822; `p = 0.0020` / `0.0020`) | -1.07 (2.10 vs 3.17) |
| `particle-1` (10) | Arm 1 vs Arm 0 | -$0.0278 (-$0.0793 to +$0.0238; `p = 0.3223` / `0.2656`) | -5,876 (-105,523 to +93,772; `p = 0.7695` / `0.9063`) | -7.10 (-16.73 to +2.53; `p = 0.1250` / `0.1348`) |
| `particle-1` (10) | Arm 1 vs Arm 2 | **-$0.0387** (-$0.0782 to +$0.0008; `p = 0.0195` / `0.0215`) | **-112,635** (-229,984 to +4,715; `p = 0.0273` / `0.0273`) | -5.47 (8.37 vs 13.83) |
| `gemini-4-neon` (10) | Arm 1 vs Arm 0 | **-$0.1534** (-$0.2470 to -$0.0597; `p = 0.0098` / `0.0098`) | **-29,055** (-51,330 to -6,780; `p = 0.0195` / `0.0215`) | **-1.63** (-3.17 to -0.10; `p = 0.0508` / `0.0469`) |
| `gemini-4-neon` (10) | Arm 1 vs Arm 2 | **-$0.5235** (-$0.6509 to -$0.3960; `p = 0.0020` / `0.0020`) | **-174,456** (-208,086 to -140,825; `p = 0.0020` / `0.0020`) | -0.43 (8.37 vs 8.80) |
| **Pooled (30 triplets)** | **Arm 1 vs Arm 0** | **-$0.1346** (-$0.1872 to -$0.0821; `p = 0.00001`, 25/30 lower) | -20,082 (-50,179 to +10,016; `p = 0.1871`, 24/30 lower) | **-3.94** (-6.94 to -0.95; `p = 0.0103`, 23/30 fewer) |
| **Pooled (30 triplets)** | **Arm 1 vs Arm 2** | **-$0.3082** (-$0.3972 to -$0.2191; `p = 0.00001`, 29/30 lower) | **-118,491** (-157,789 to -79,192; `p = 0.00001`, 28/30 lower) | -2.32 (6.28 vs 8.60) |

On `particle-1`, Arm 1 wins clearly against legacy Arm 2 (`p = 0.0195` cost, `p = 0.0273` non-cached input), while the Arm 1 vs Arm 0 paired CIs are wide at N=10 because individual `particle-1` sessions occasionally wander into 20+ verification tool calls (one Arm 1 repeat took 23 hops on Turn 1). Every point-comparison clause of `evaluateTailEphemeralGate` still clears cleanly on `particle-1` (27.9% lower mean cost/session, 30.5% lower cost/exact turn, 3.1% lower non-cached input, 7.10 fewer hops/turn, +3.3 pp higher accuracy).

## Table 4: `evaluateTailEphemeralGate` verdict matrix

| Gate clause | Opus 5.5 | `particle-1` | Gemini 4 Neon | Pooled |
|---|---|---|---|---|
| `all_sessions_complete` (10/10 per arm; 30/30 pooled) | PASS | PASS | PASS | PASS |
| `no_duplicate_keys` (0) | PASS | PASS | PASS | PASS |
| `all_billed_turns_have_usage` | PASS | PASS | PASS | PASS |
| `no_unreconciled_reservations` (0) | PASS | PASS | PASS | PASS |
| `arm1_non_inferior_accuracy` (within 5 pp of max baseline) | PASS (0.0 pp) | PASS (+3.3 pp) | PASS (0.0 pp) | PASS (+1.1 pp) |
| `arm1_zero_prefix_mutations` (0 warm mutations) | PASS (0/82) | PASS (0/131) | PASS (0/100) | PASS (0/313) |
| `arm1_lower_usd_per_session` (strictly < Arm 0 and Arm 2) | PASS (-43.5% / -55.6%) | PASS (-27.9% / -35.1%) | PASS (-21.0% / -47.6%) | PASS (-30.1% / -49.6%) |
| `arm1_lower_usd_per_exact` (strictly < Arm 0 and Arm 2) | PASS (-43.5% / -55.6%) | PASS (-30.5% / -37.4%) | PASS (-21.0% / -47.6%) | PASS (-30.9% / -50.2%) |
| `arm1_lower_non_cached_vs_arm2` (strictly < Arm 2) | PASS (-62.3%) | PASS (-37.8%) | PASS (-58.4%) | PASS (-50.3%) |
| `arm1_non_cached_le_arm0` (<= Arm 0) | PASS (-38.0%) | PASS (-3.1%) | PASS (-18.9%) | PASS (-14.7%) |
| `arm1_fewer_tool_hops_vs_arm0` (strictly < Arm 0) | PASS (-3.10) | PASS (-7.10) | PASS (-1.63) | PASS (-3.94) |
| `arm1_high_hop1_opens` (>= 70%) | PASS (100.0%) | PASS (100.0%) | PASS (100.0%) | PASS (100.0%) |
| **Overall gate** | **PASS (GO)** | **PASS (GO)** | **PASS (GO)** | **PASS (GO)** |

## Residual failure analysis and upstream notes for `gbrain`

- **All 8 missed turns across the 270 scored turns occurred on `particle-1` (0 misses on Opus 5.5 and Gemini 4 Neon):**
  - `arm1_proactive_tail` (2 misses, both Turn 1 `active_inventory`; 20/20 on Turns 2 and 3): `r3` wandered for 23 hops and hallucinated sequential placeholder IDs (`stn-1a2b`, `stn-3c4d`, ...); `r9` opened the canonical registry on hop 1 and returned 24 IDs, only 1 of which matched the 30 active stations (29 missing, 23 extra).
  - `arm0_cold_start` (3 misses): `r5` Turn 2 included 12 extra sensor IDs; `r6` Turn 1 wandered 32 hops and mixed station IDs; `r10` Turn 1 submitted 33 stations instead of 30.
  - `arm2_proactive_prefix_mutating` (3 misses): `r5` Turn 3 missed 9 bulletins and added 10 extra; `r9` Turn 1 passed wrong argument key `stations` instead of `ids` after 34 hops; `r10` Turn 1 stopped with `no_tool_call` (unsubmitted).
- **Post-hop-1 over-verification on Neon and `particle-1`:** Even with 100.0% hop-1 opens on `arm1_proactive_tail`, `gemini-4-neon` averaged `8.37` tool hops/turn and `particle-1` averaged `8.37` tool hops/turn vs Opus 5.5's `2.10` hops/turn. Both models opened the canonical registry first and then ran extra searches or spot-checks on individual entity pages. Signaling registry completeness or recency more clearly in registry headers or proactive notes is a concrete next lever for `gbrain`.
- **Upstream prior-context notes for `gbrain` (`src/core/context/prior-context.ts`):**
  1. During an earlier aborted counted launch before the final clean run, `particle-1` called `get_page({ slug: "reference/dispatch-manifest", grep: "Entered: 2026-12" })` during Turn 2; `gbrain v0.60.833.0`'s prior-context tracker suppressed the whole slug on Turn 3 Step 0 because any prior `get_page` call marks the slug as opened. While valid for the runner's step-0 guard (fixed in Commit `67ed605ce` so the harness checks only unopened slugs), `gbrain` should consider distinguishing partial `grep`/`section` reads from full-page opens in `prior-context.ts` so a narrow grep on Turn `k-1` cannot suppress a full-page proactive pointer needed on Turn `k`.
  2. As noted in PR 1 (GST-6223), `prior-context.ts:72,146,176` fallback catalog detection still expects double-newline `"\n\n[gbrain "` trailers rather than single-newline `"\n[gbrain "` joins when tool names are stripped by a host.

## Methods and provenance

- **Pre-paid verification (all passed before counted spend):** `attestPreregistration` verified the committed, pushed preregistration on `origin`; `assertCountedBuildMatchesRegistry` bound `gbrain v0.60.833.0` (`84745bef`, `package_sha256` `03eecb63...`); keyless `runKeylessBaseline`, `checkListPagesSuppressionSafe` (`safe: true`, `network_attempts: 0`), and all 4 planted-bug `selftest` faults passed; 1-call per-provider live preflight passed under `PaidRequestGuard`; and a separate 1-repeat uncounted pilot across all 3 models x 3 arms (9 sessions / 27 turns) passed `verifyPilotReceiptForCounted` with 0 Arm 1 warm prefix mutations, 0 errors, and 0 unreconciled reservations.
- **Provider request metadata persisted per attempt:**
  - `anthropic:claude-opus-5-5`: `350` attempts, `max_tokens: 8192`, `response_model: "claude-opus-5-5"`, `temperature: null`.
  - `gemini:gemini-4-neon`: `336` attempts, `effort: "high"`, `max_completion_tokens: 32768`, `response_model: "gemini-4-neon"`, `temperature: null`.
  - `particle:particle-1`: `563` attempts (counted session steps; 1-call preflights excluded across all three models), `effort: "high"`, `max_completion_tokens: 16000`, `response_model: "particle-ai/particle-1"`, `service_tier: "default"`, `weight_version: null` (not emitted by live Particle responses on this date), `temperature: null`.
- **Clean run ancestry:** Counted execution ran on clean commit `67ed605ce283973300b13bfa84c2d438e333185e` (`worktree_clean: true`, `concurrency: 4`). Private spend totals, ledger caps, and raw session transcripts stay out of this repository per repository hygiene policy.

### Reproduce and inspect

All commands run from the repository root with `bun`:

1. **Keyless verification (0 network calls, no API keys required):**
   ```bash
   bun eval/runner/inventory-proactive.ts --mode ci --output /tmp/invp-ci
   bun eval/runner/inventory-proactive.ts --mode selftest --output /tmp/invp-selftest
   ```
   Writes deterministic corpus, prefix-stability, `list_pages` suppression, and planted-bug receipts to `/tmp/invp-ci` and `/tmp/invp-selftest`.
2. **Counted live reproduction (requires `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, and `PARTICLE_API_KEY`):**
   Reuse one window-capped SQLite ledger under the gitignored `.budget/` directory (or outside the repository) across separate pilot and counted run IDs, and put both `--output` directories outside the repository (such as `/tmp/...`) so pilot artifacts do not alter `execution.source_tree.sha256` before the counted run. If using separate ledger files instead, partition their caps so `<pilot-cap> + <counted-cap> <= <window-cap>`:
   ```bash
   # Initialize a single window-capped ledger under gitignored .budget/ (or outside the repo)
   bun eval/runner/budget-ledger.ts init --budget-ledger .budget/invp-window.sqlite --program-cap-usd <window-cap> --reason "inventory-proactive window"
   # Open the dedicated <=10% 1-repeat pilot run inside that ledger (prints <pilot-run-id>)
   bun eval/runner/budget-ledger.ts open --budget-ledger .budget/invp-window.sqlite --runner inventory-proactive --budget-usd <pilot-cap>

   # Step 1: 1-repeat uncounted pilot (observed wall-clock: 3.9 min at concurrency 4)
   bun eval/runner/inventory-proactive.ts --mode counted-confirmation --paid --pilot \
     --budget-run-id <pilot-run-id> --budget-ledger .budget/invp-window.sqlite \
     --counted-budget-usd <counted-cap> \
     --paid-window <unit> --window-cap-usd <window-cap> \
     --concurrency 4 --output /tmp/invp-pilot

   # Open a separate counted confirmation run inside the same window-capped ledger (prints <counted-run-id>)
   bun eval/runner/budget-ledger.ts open --budget-ledger .budget/invp-window.sqlite --runner inventory-proactive --budget-usd <counted-cap>

   # Step 2: 10-repeat counted confirmation (90 sessions / 270 turns; observed wall-clock: 22.9 min at concurrency 4)
   bun eval/runner/inventory-proactive.ts --mode counted-confirmation --paid \
     --pilot-receipt /tmp/invp-pilot/receipt.json \
     --budget-run-id <counted-run-id> --budget-ledger .budget/invp-window.sqlite \
     --paid-window <unit> --window-cap-usd <window-cap> \
     --concurrency 4 --output /tmp/invp-counted
   ```
   Each run writes a full private `receipt.json` and per-session logs under its `--output` directory.
3. **Redact a private receipt into the committed public format:**
   ```bash
   bun eval/runner/inventory-proactive.ts --mode redact-counted \
     --input <empty-counted-dir>/receipt.json \
     --output /tmp/receipt-public.json \
     --runner-commit <clean-commit-sha>
   ```
   Committed public receipt: [`docs/benchmarks/2026-12-10-inventory-proactive-v060833/receipt-public.json`](2026-12-10-inventory-proactive-v060833/receipt-public.json).
4. **Recompute `pass^3` consistency estimates and 95% cluster-bootstrap CIs locally from the committed public receipt:**
   ```bash
   bun -e '
   import { readFileSync } from "node:fs";
   import { summarizePassK, comparePassK } from "./eval/runner/stats/pass-k.ts";
   const pub = JSON.parse(readFileSync("docs/benchmarks/2026-12-10-inventory-proactive-v060833/receipt-public.json", "utf8"));
   const arms = ["arm0_cold_start", "arm1_proactive_tail", "arm2_proactive_prefix_mutating"];
   const toTasks = (sessions) => {
     const byTurn = new Map();
     for (const s of sessions) for (const t of s.turns) byTurn.set(t.turn_id, [...(byTurn.get(t.turn_id) ?? []), Boolean(t.answer?.exact_match)]);
     return [...byTurn.entries()].map(([task_id, outcomes]) => ({ task_id, cluster: task_id, outcomes }));
   };
   for (const [m, entry] of Object.entries(pub.data.by_model)) {
     const t = Object.fromEntries(arms.map((a) => [a, toTasks(entry.sessions[a])]));
     console.log(m, Object.fromEntries(arms.map((a) => [a, summarizePassK(t[a], { k: 3 }).pass_hat_k])), comparePassK(t.arm0_cold_start, t.arm1_proactive_tail, { k: 3 }));
   }
   const pooled = Object.fromEntries(arms.map((a) => [a, toTasks(Object.values(pub.data.by_model).flatMap((e) => e.sessions[a]))]));
   console.log("pooled", Object.fromEntries(arms.map((a) => [a, summarizePassK(pooled[a], { k: 3 }).pass_hat_k])), comparePassK(pooled.arm0_cold_start, pooled.arm1_proactive_tail, { k: 3 }));
   '
   ```

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

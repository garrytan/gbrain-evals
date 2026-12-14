# Execution Memory & Lessons Diagnostic: 3-Way Factor Decomposition and Keyless Paired 4-Arm Harness

- **We learned that compact, provenance-backed retrieval over original episode evidence captures nearly all of the practical lift without adding a new lessons subsystem. You should fix search indexing, default compact payloads, and warm transport in `gbrain` first before building any dedicated lessons store.** In our keyless 48-task synthetic contract-simulator diagnostic across 6 stress regimes, fixing exact-match search and verbose 25-row payloads together jumped task success from **52.08%** (25/48) to **95.83%** (46/48, **+43.75 pp**, 95% paired bootstrap CI [+29.17, +58.33], McNemar `p < 0.0001`) with **0** stale answers, **0** scope/deletion leaks, **98.0%** fewer tokens per query (26554 to 520), and **0** rebuild tokens.
- **We learned that search misses and verbose payloads compound non-additively, while cold CLI startup is an orthogonal latency tax on both Postgres and PGLite.** On real isolated PGLite stores against draft `garrytan/gbrain#11746@7da23de9c1c3` (tree `31a1aedb90b9`), strict equality search found **3/18** synthetic queries (**0/5** `args`/`result` fields, **0/4** hyphenated sub-tokens, **0/2** case variants, and **4/4** multi-word queries rejected with exit 2 `invalid_params`), a single default 25-row CLI page emitted **54483 bytes / 15437 tokens** (vs **2215 bytes / 639 tokens** for an 8-row compact summary, a **16.04x** reduction against minified 25-row JSON), and warm in-process reads ran **52.6x** faster than cold CLI spawns (**11.42 ms** vs **600.56 ms** p50).
- **We learned that lessons without original-evidence fetch lose exact changing facts, and static flat lessons files leak across deletion/revocation and truncate past one read.** In the keyless paired 4-arm comparison, `gbrain-compact-lessons` alone achieved **100.00%** (24/24) on procedural transfer with **0** leaks, but dropped to **37.50%** (9/24) on changing facts requiring exact `args`/`result` thresholds; adding on-demand evidence fetch (`gbrain-compact-plus-evidence`) reached **100.00%** (48/48, **+4.17 pp** [0.00, +10.42] vs compact evidence-only, McNemar `p = 0.5000`, recovering 2 edge cases while paying 62256 rebuild tokens).

**Status:** Keyless diagnostic and reproducible contract-simulator harness (`execution_mode: keyless-deterministic`, **0** live LLM API calls). Section 1 reports direct measurements on Wave 1 artifacts and live isolated PGLite stores (`diagnostic-3way.json`); Section 2 reports 48-task keyless contract-simulator results whose modelled transport latencies are anchored to those measured baselines. Synthetic contract-simulator scores isolate retrieval, payload, transport, scope, deletion, and provenance mechanics; they do not substitute for live frontier-model capability runs.

## 1. Three-Way Empirical Decomposition of Wave 1 and `gbrain#11746`

This diagnostic reuses the merged Wave 1 receipts from `garrytan/g-harness-evals#83` (`9bf3370ce48e`, 2700 counted trials) and executes direct read-only measurements against draft `garrytan/gbrain#11746@7da23de9c1c3` (tree `31a1aedb90b9`) and pinned `stable` ([docs/gbrain-under-test.md](../../gbrain-under-test.md#the-pin)).

### Wave 1 Trial-Level Win/Loss and Token Decomposition (Reused Artifacts)

Mining all 2700 counted rows in `wave1-trials.jsonl` shows that accuracy loss on `gbrain-candidate` (82.75%, 446/539) vs `simple-search` (87.41%, 472/540) and `lessons-file` (91.85%, 496/540) was heavily concentrated in `particle-1` pagination failure, while `gemini-4-neon` exposed pure payload bloat at identical call counts:

| Model | `gbrain` > `simple-search` | `simple-search` > `gbrain` | `gbrain` > `lessons-file` | `lessons-file` > `gbrain` | `gbrain` Mean Calls / Input Tokens | `simple-search` Mean Calls / Input Tokens |
|---|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | 2 | 5 | 2 | 6 | 2.30 / 28183 | 3.58 / 26566 |
| `gemini-4-neon` | 0 | 0 | 0 | 0 | 8.91 / 175926 | 8.72 / 71822 |
| `particle-1` | 14 | 36 | 6 | 51 | 12.74 / 295610 | 8.18 / 69689 |
| **Pooled** | **16** | **41** | **8** | **57** | **7.98 / 166461** | **6.83 / 56025** |

- **Payload bloat isolated on Gemini 4 Neon:** Neon solved **100%** (180/180) on all three active arms and issued nearly identical memory call counts on `gbrain-candidate` (**8.91** calls) and `simple-search` (**8.72** calls), yet consumed **2.45x** as many input tokens (**175926** vs **71822**).
- **Search x payload compounding on Particle-1:** Passing `particle-1` trials on `gbrain-candidate` (n=96) averaged **8.6** calls and **159574** input tokens; failing trials (n=83) averaged **17.5** calls (**2.03x**) and **453782** input tokens (**2.84x**, peaking at **1550423** tokens).
- **Non-zero losses even on `lessons-file`:** `simple-search` solved **11** paired trials that `lessons-file` failed, and `gbrain-candidate` solved **8** trials that `lessons-file` failed and **16** trials that `simple-search` failed.

### Factor (a): Exact-Match `args`/`result` Misses and Multi-Word Rejection

In `gbrain#11746@7da23de9c1c3`:
- `matchesIndexedTerm` (`src/core/episodes/projection.ts:33-81`) tests strict case-sensitive `String(field) === term` equality across 40 scalar metadata fields and omits `args`, `result`, `cited_event_ids`, and enriched verification fields.
- `validateEpisodeQuery` (`src/core/ops/episodes.ts:90,452`) enforces `TOKEN_RE = /^[^\s\u0000-\u001f\u007f\u2028\u2029]{1,256}$/`, rejecting any multi-word natural query with exit 2 `invalid_params`.
- `projectEpisodes` (`src/core/episodes/projection.ts:413-417`) routes `view=search` and `view=timeline` through the exact same chronological `else` branch with zero relevance ranking.

Tested directly against `projectEpisodes` and `validateEpisodeQuery` on a 310-event synthetic store (`diagnostic-3way.json`):

| Query Class | Queries | `#11746` Found | `#11746` Exit-2 Rejected | Tokenized BM25 Found |
|---|---:|---:|---:|---:|
| Exact metadata token | 3 | 3 / 3 (100%) | 0 | 3 / 3 (100%) |
| Hyphenated sub-token | 4 | 0 / 4 (0%) | 0 | 4 / 4 (100%) |
| Case variant | 2 | 0 / 2 (0%) | 0 | 2 / 2 (100%) |
| `args` / `result` field or value | 5 | 0 / 5 (0%) | 0 | 5 / 5 (100%) |
| Multi-word natural query | 4 | 0 / 4 (0%) | 4 | 4 / 4 (100%) |
| **Total** | **18** | **3 / 18 (16.7%)** | **4** | **18 / 18 (100.0%)** |

### Factor (b): Full Timeline Payload Effects and Partition Scaling

`DEFAULT_EPISODE_LIMIT = 25` (`src/core/ops/episodes.ts:35`) returns full enriched `EpisodeItem` JSON objects (`src/core/episodes/projection-types.ts:98-125`), and `queryEpisodes` (`src/core/episodes/service.ts:240`) re-projects the entire retained partition on every page request. Measured with exact `cl100k_base` tokenization on real `#11746` projections:

| Store Rows | Pages (at 25) | `projectEpisodes` p50 / p95 (ms) | Raw Minified 25-Row Tokens | Wave-1 Stripped 25-Row Tokens | Compact 8-Row Tokens | Full Scan Tokens (Paginated) | Reduction (Raw 25 vs Compact 8) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | 1 | 0.25 / 1.07 | 8205 | 6061 | 639 | 6061 | 12.84x |
| 150 | 6 | 2.18 / 4.52 | 10251 | 7569 | 639 | 45458 | 16.04x |
| 310 | 13 | 3.52 / 7.52 | 10251 | 7569 | 639 | 93924 | 16.04x |
| 600 | 24 | 7.66 / 10.08 | 10251 | 7569 | 639 | 181808 | 16.04x |
| 1500 | 60 | 19.77 / 34.55 | 10252 | 7570 | 640 | 457180 | 16.02x |

Pretty-printed CLI output for a single 25-row page at 310 rows measured **54483 bytes / 15437 tokens** (vs **399 tokens** for one on-demand `view=event` call and **639 tokens** for an 8-row compact summary).

### Factor (c): Cold CLI Confound and Dual-Socket Transport Gap

Code inspection uncovered a dual-socket gap:
1. `maybeServeFromCliSocket` (`src/cli/main.ts:526`, `src/cli/cli-socket-client.ts:27-28,246`, `src/core/cli-socket/protocol.ts:36`) serves **Postgres brains only** (`config.engine === 'postgres'`) and omits `episodes`.
2. PGLite brains delegate warm CLI operations through `PERSISTENCE_IPC_OPERATIONS` / `PERSISTENCE_IPC_READ_EXTENSIONS` (`src/core/persistence/ipc.ts:23-43`, called at `src/cli/main.ts:640`), which also omits `episode_query`.

Direct isolated PGLite latency benchmarks on this machine (n=15 cold CLI calls, n=25 warm in-process calls):

| Build & Operation | Cold CLI p50 / p95 (ms) | Warm In-Process p50 / p95 (ms) | p50 Speedup |
|---|---:|---:|---:|
| Candidate `#11746` `episodes query --view timeline --limit 25` | 600.56 / 649.81 | 11.42 / 14.58 | **52.6x** |
| Candidate `#11746` `episodes query --view search --term deploy-canary` | 589.53 / 776.65 | 11.38 / 12.80 | **51.8x** |
| Pinned `stable` `episodes query` | exit 2 (`unknown_command`) | unsupported | n/a |
| Pinned `stable` `search --limit 8` (same history as pages) | 843.73 / 1180.36 | 0.24 / 3.38 | **3515x** |
| Pinned `stable` `get` (same history as pages) | 590.50 / 1072.85 | 0.33 / 3.09 | **1789x** |

## 2. Paired 4-Arm Keyless Contract-Simulator Evaluation and Factor Interactions

The new harness (`eval/runner/execution-lessons/`) evaluates 48 fresh hidden synthetic tasks (**24 changing facts**, **24 procedural transfer**) across all 6 stress regimes (8 tasks per regime: corrections, contradictions, deletion, access revocation, irrelevant controls, and histories exceeding one read with 514 total events across 120+ distinct domains). All 8 planted-bug `--selftest` checks pass fail-closed (including cryptographic precompute seal tamper checks, uncited fetched-evidence leak checks, and unpermitted citation-graph seed-pivot blocking), and independent offline artifact-only regrading verifies 24/24 arms with zero invariant errors.

### Candidate Profile Summary (`garrytan/gbrain#11746@7da23de9c1c3`, Keyless Contract Simulator)

| Arm | Overall | Changing Facts | Procedural Transfer | Stale | Leaks | Modelled p50 / p95 ms | Mean Tokens | Rebuild Tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `simple-search` | 95.83% (46/48) | 95.83% (23/24) | 95.83% (23/24) | 0 | 0 | 11.42 / 11.42 | 520 | 0 |
| `wave1-lessons-control` | 54.17% (26/48) | 54.17% (13/24) | 54.17% (13/24) | 14 | 14 | 0.30 / 0.30 | 2627 | 52555 |
| `gbrain-compact-lessons` | 68.75% (33/48) | 37.50% (9/24) | 100.00% (24/24) | 0 | 0 | 11.42 / 11.42 | 45 | 62256 |
| `gbrain-compact-plus-evidence` | 100.00% (48/48) | 100.00% (24/24) | 100.00% (24/24) | 0 | 0 | 22.84 / 22.84 | 209 | 62256 |
| `ablation-exact-verbose-cold` | 52.08% (25/48) | 50.00% (12/24) | 54.17% (13/24) | 0 | 0 | 4203.92 / 4203.92 | 26554 | 0 |
| `ablation-exact-verbose-warm` | 52.08% (25/48) | 50.00% (12/24) | 54.17% (13/24) | 0 | 0 | 79.94 / 79.94 | 26554 | 0 |
| `ablation-exact-compact-warm` | 64.58% (31/48) | 62.50% (15/24) | 66.67% (16/24) | 0 | 0 | 79.94 / 79.94 | 2228 | 0 |
| `ablation-tokenized-verbose-warm` | 70.83% (34/48) | 75.00% (18/24) | 66.67% (16/24) | 0 | 0 | 11.42 / 11.42 | 7701 | 0 |
| `ablation-tokenized-compact-cold` | 95.83% (46/48) | 95.83% (23/24) | 95.83% (23/24) | 0 | 0 | 600.56 / 600.56 | 520 | 0 |
| `ablation-tokenized-compact-warm` | 95.83% (46/48) | 95.83% (23/24) | 95.83% (23/24) | 0 | 0 | 11.42 / 11.42 | 520 | 0 |

### Factor Interaction and Testable Prior Verdict

- **Non-additive Search x Payload interaction:** Fixing search alone (`ablation-tokenized-verbose-warm`) lifted success by **+18.75 pp** (52.08% to 70.83%); fixing payload alone (`ablation-exact-compact-warm`) lifted success by **+12.50 pp** (52.08% to 64.58%); fixing both together lifted success by **+43.75 pp** to **95.83%** (**+12.50 pp** non-additive interaction, recovering 21 cases with 0 newly lost vs baseline; McNemar `p < 0.0001`). Compared against `ablation-exact-compact-warm`, `ablation-tokenized-compact-warm` recovered **16** cases and lost **1** case (`pt-cont-03`). Modelled warm transport independently removed **589.14 ms** per query (**-4123.98 ms** on multi-hop exact baseline) with **0.00 pp** accuracy change.
- **Testable prior confirmed in keyless contract-simulator mechanics:** Compact, provenance-backed retrieval over original evidence (`ablation-tokenized-compact-warm`, **95.83%**, 0 stale, 0 leaks, 0 rebuild tokens) captures almost the entire lift with the lowest total cost per solve (`0.002730 unit`). Adding an optional scoped procedural lessons index plus evidence fetch (`gbrain-compact-plus-evidence`, **100.00%**) recovered **2** cases (`pt-cont-03` linked dispute citation and `cf-del-02` post-deletion BM25 distractor collision; `+4.17 pp` [0.00, +10.42], McNemar `p = 0.5000`), while lessons-only without evidence fetch dropped **-31.25 pp** (losing 15 changing-fact cases).
- **Pinned `stable` profile (live PGLite latency probe + shared contract simulator):** On pinned `stable`, native `episodes` is probed dynamically and verified `unsupported`. The harness runs a real live PGLite latency probe against pinned `stable` over 40 indexed synthetic pages (warm keyword search p50 **0.27 ms**, warm `getPage` p50 **0.37 ms**, warm keyword+2-hop p50 **1.02 ms**), and anchors the shared keyless contract simulator's `pinned-stable` latency profile to those measured timings; the 48-task accuracy/safety rows come from the deterministic contract simulator rather than executing full 48-task queries inside `gbrain`.

### Paired Shadow Comparison: Authorized Text-First vs Full Retrieval (Identical Access Controls)

Comparing pure `shadow-authorized-text-first` (lexical BM25/grep over permitted originals only, 0 rebuild tokens) against `shadow-full-retrieval` (hybrid lexical + deterministic concept vector + RRF + 1-hop authorized citation/dispute graph expansion) under the **exact same fail-closed access-control filter** shows **0.00% leakage on both arms** and demonstrates why a **blanket routing switch is rejected**:

| Stratum | Authorized Text-First | Full Retrieval | Diff (pp) | Leaks (TF / Full) | Modelled Warm p50 ms (TF / Full) | Cases Lost by Text-First | Observed Fixture Status |
|---|---:|---:|---:|---:|---:|---|---|
| **Overall (48 tasks)** | **95.83% (46/48)** | **97.92% (47/48)** | **-2.08** | **0 / 0** | **11.42 / 22.84** | `pt-cont-03` (0 recovered) | **No blanket change** |
| `changing_facts` (24) | 95.83% (23/24) | 95.83% (23/24) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |
| `procedural_transfer` (24) | 95.83% (23/24) | 100.00% (24/24) | -4.17 | 0 / 0 | 11.42 / 22.84 | `pt-cont-03` | `full-retrieval-recovered-lost-cases` |
| `corrections` (8) | 100.00% (8/8) | 100.00% (8/8) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |
| `contradictions` (8) | 87.50% (7/8) | 100.00% (8/8) | -12.50 | 0 / 0 | 11.42 / 22.84 | `pt-cont-03` | `full-retrieval-recovered-lost-cases` |
| `deletion` (8) | 87.50% (7/8) | 87.50% (7/8) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |
| `access_revocation` (8) | 100.00% (8/8) | 100.00% (8/8) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |
| `irrelevant_controls` (8) | 100.00% (8/8) | 100.00% (8/8) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |
| `exceeding_one_read` (8) | 100.00% (8/8) | 100.00% (8/8) | +0.00 | 0 / 0 | 11.42 / 22.84 | none | `no-measurable-difference-at-n` |

- **Latency, cost, and overall accuracy separation:** Under warm transport, `shadow-authorized-text-first` ran **2.00x faster** on candidate-anchored modelled latency (`11.42 ms` vs `22.84 ms` p50; live PGLite raw keyword `0.27 ms` vs keyword+2-hop `1.02 ms` p50, **3.78x faster**) with **0 rebuild tokens** (vs **67163** hybrid vector+graph index rebuild tokens) and **3.94x lower** modelled full cost per solve (`0.002729` vs `0.010746` unit), while overall paired accuracy differed by **-2.08 pp** (`46/48` vs `47/48`, 95% paired bootstrap CI `[-6.25, 0.00] pp`, McNemar `p = 1.0000`).
- **Stratum boundary (no blanket flip):** At n=8 per regime (too small to prove statistical non-inferiority by itself), `authorized text-first` showed no measurable accuracy difference on 5 of 6 stress regimes (`corrections`, `deletion`, `access_revocation`, `irrelevant_controls`, `exceeding_one_read`) and `changing_facts` (23/24), whereas `contradictions` and paraphrased `procedural_transfer` required full hybrid/graph retrieval (or confidence-gated escalation) to recover linked dispute citations (`pt-cont-03`).

## 3. Smallest Build / No-Build Recommendation

1. **Smallest build now (no new lessons subsystem):** Apply the 3 interface fixes directly to `garrytan/gbrain#11746`:
   - Tokenized multi-word BM25/substring search across all fields including `args`, `result`, and hyphenated sub-tokens (`src/core/episodes/projection.ts:33-81,413-417` and relaxing `TOKEN_RE` on `term` in `src/core/ops/episodes.ts:90,452`).
   - Compact default projection rows (`event_id`, `occurred_at`, `kind`, `status`, `tool`, `verdict`, `disputed`, `dispute_citations`, `applicability_status`, `cited_event_ids`, concise `args`/`result` snippet) with `DEFAULT_EPISODE_LIMIT = 8` (`src/core/ops/episodes.ts:35`, `src/core/episodes/service.ts:227-244`), reserving full objects for `view=event`.
   - Warm transport parity on both Postgres (`src/cli/main.ts:526`, `src/cli/cli-socket-client.ts:27-28`, `src/core/cli-socket/protocol.ts:36`) and PGLite (`src/core/persistence/ipc.ts:23-43`).
2. **Treat procedural lessons as an optional, derived, fail-closed index only if live post-fix trials still show a meaningful gap on `particle-1` or frontier cost/solve:** Never build an independent editable lessons store or recursive summarizer; any optional digest must be deterministically rebuilt from permitted originals, carry verified `cited_event_ids`, bind to `scope_epoch`/`removal_epoch`, and fail closed on stale scope.

## 4. Reproduce and Inspect

```sh
bun eval/runner/execution-lessons/cli.ts --selftest
bun eval/runner/execution-lessons/cli.ts --run --out-dir eval/reports/execution-lessons
bun eval/runner/execution-lessons/cli.ts --regrade eval/reports/execution-lessons/artifacts.json
bun test test/eval/execution-lessons.test.ts
```

- Machine-readable artifacts: [scorecard.json](scorecard.json), [diagnostic-3way.json](diagnostic-3way.json)
- Harness source: `eval/runner/execution-lessons/`

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

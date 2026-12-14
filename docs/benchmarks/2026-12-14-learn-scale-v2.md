# Memory scaling across 100 to 100k operational histories: compact retrieval repairs beat derived lessons on economics and dense histories

- **Status:** Independently verified confirmatory v2 main scale study
- **Study ID:** `gbrain-evals-2026-12-14-learn-scale-v2` ([v2 registry](preregistrations.d/learn-scale-2026-12-14-v2.json): `2026-12-14-learn-scale-v2`; frozen v1 registry: [learn-scale-2026-12-14.json](preregistrations.d/learn-scale-2026-12-14.json)).
- **Preregistration:** [v2 Amendment](2026-12-14-learn-scale-preregistration-v2-amendment.md) frozen 2026-12-14 at `aca2f6343ae19ebfc2f08c5e83d9c55d34235373`, amending frozen [v1 Preregistration](2026-12-14-learn-scale-preregistration.md) (`82512030b74a9b7666a74120bf5b1797956b1d35`, PR #831).
- **Frozen evidence:** [report.json](2026-12-14-learn-scale-v2/report.json), [preflight-public.json](2026-12-14-learn-scale-v2/preflight-public.json), [records/trials.jsonl.gz](2026-12-14-learn-scale-v2/records/trials.jsonl.gz) (SHA-256 `07bf88d61a3aa84057a57450356c0545cda3ea2b2904c1e7d721a5c1199a0df9`), and offline recount [recount.ts](2026-12-14-learn-scale-v2/recount.ts).
- **gbrain pin and implementation boundary:** Repository pin linked at [docs/gbrain-under-test.md](../gbrain-under-test.md#the-pin) (`github:garrytan/gbrain#1798513af32df6eadbb6f4c79aff94b90d6b0f25`). All five arms executed strictly inside the isolated harness ([eval/suites/learn-scale/arms.ts](../../eval/suites/learn-scale/arms.ts)); `repaired-full-retrieval` ran `isolated-harness-bm25-compact-citation-v1` and does **not** measure unbuilt or patched `garrytan/gbrain#11746` end-to-end product code.
- **Subjects and grading:** `openai/gpt-6.3-astra`, `google/gemini-4-neon`, and `anthropic/claude-opus-5-5`; zero LLM judge calls (100% deterministic network-disabled artifact verifier). `particle:particle-1` was not run (`models_not_run`: fixed three-model frontier comparison; no `particle:` route wired in Phase 1).
- **Responsible for the study:** Garry Tan / `garrytan/gbrain-evals`. Research prose drafted directly from frozen public evidence by the execution thread (`google/gemini-4-neon`, used instead of a separate `openai/gpt-6.3-astra` prose subagent to keep orchestration lean; zero model authorship claimed) and audited by a separate read-only non-author verifier subagent (`google/gemini-4-neon`, `xhigh`, recorded in [Section 8](#independent-non-author-verification)). Because `google/gemini-4-neon` is also an evaluated subject, note that all grading is 100% deterministic code (`recount.ts`, zero LLM judge calls), eliminating same-family judging risk.

Settled call: Prioritize isolated compact-projection, 1-hop (and 2-hop) citation-graph, and warm-transport retrieval repairs in a separate production verification run on patched `gbrain` rather than building a derived lessons pipeline. Under Decision Clause 2 of the v2 preregistration, `repaired-full-retrieval` (`isolated-harness-bm25-compact-citation-v1`) achieves verified crossover over `keyword` at scale `10,000` pooled (and `100,000` in both density regimes) across all three frontier models with finite 1 to 12 reuse break-even on 11/12 cells and 43% to 51% lower 100k cost per verified solve, whereas `compact-lessons-plus-evidence` carries higher marginal inference cost than `keyword` with no finite break-even at any crossover scale, 230x higher modeled 100k 2-corpus curation overhead, and two 100k dense-history regressions leaving `constant-proportion` inconclusive on all three models.

## 1. Abstract and Plain-Language Takeaways

- **We learned that compact inline supersession projections plus ACL-checked 1-hop citation expansion (`repaired-full-retrieval`, `isolated-harness-bm25-compact-citation-v1`) overtake plain authorized BM25 `keyword` starting at `10,000` entries on all three frontier models (`+30.6 pp` at `10k`, Holm-4 `p = 0.00293`; `+44.4 pp` at `100k`, Holm-4 `p = 0.00012`, `0` regressions) while cutting 100k cost per verified solve by 43.0% to 51.0% (`$0.00888` to `$0.01187` vs `$0.01813` to `$0.02140`) and breaking even in 1 to 12 reuses on 11/12 model-scale cells. You should prioritize compact projections and citation-graph expansion in production retrieval verification before adding a derived lessons pipeline.**
- **We learned that distilling histories into `compact-lessons-plus-evidence` matches `repaired-full-retrieval` within sampling noise overall (`142/144` vs `140/144` on Neon and Opus, `+1.39 pp`, 95% CI `[-2.08, +4.86] pp`, McNemar `p = 0.6875`; `142/144` vs `139/144` on Astra, `+2.08 pp`, `p = 0.4531`), but pays higher marginal inference cost than `keyword` at every crossover scale (`never_higher_marginal` break-even at `1k`, `10k`, and `100k` on all three models), incurs 230x higher modeled 100k 2-corpus curation overhead (`$21.512` pooled across both regimes / `$10.756` mean per corpus vs `$0.093` pooled / `$0.047` mean per corpus, `$0.641` to `$0.643` per verified solve at 100k), and suffers two 100k dense-history regressions (`cl-22`, `cl-24`) that drop its `constant-proportion` regime verdict to `INCONCLUSIVE`. You should avoid offline lesson-distillation pipelines unless reuse counts and multi-hop chain depths justify the curation tax and distillation loss is explicitly controlled.**
- **We learned that plain authorized `keyword` saturates small histories (`36/36 = 100.0%` at scale `100` on all three models) and beats a fixed-budget chronological `notebook` by `+44.4 pp` at `100` and `+33.3 pp` at `1k`, before degrading to `0/18 (0.0%)` on history-dependent queries at `100k` due to noise dilution and stale-record reuse (`24` to `25` stale-reuse failures per model). You should keep plain authorized keyword search below `1k` entries and verify any proposed production `gbrain` retrieval change on patched `gbrain#11746` separately, because this study tested an isolated harness simulator rather than production `gbrain`.**

**Question.** As an agent's verified operational history grows across four orders of magnitude (`100`, `1k`, `10k`, and `100k` entries) with corrections, contradictions, deletions, access revocations, and distractors, at what history scale (if any) do compact scoped lessons with on-demand original evidence or repaired full retrieval beat a strong authorized keyword baseline on verified task success and total lifecycle cost per verified solve?

**Design.** We ran a preregistered, paired, 5-arm scaling benchmark (`no-memory`, `notebook`, `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval` implemented as `isolated-harness-bm25-compact-citation-v1`) across 4 scales (`100`, `1k`, `10k`, `100k`), 2 density regimes (`fixed-relevant` and `constant-proportion`), and 3 frontier models (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5-5`) under matched `4,096`-token retrieval context limits, `6,144`-token prompt ceilings, `4`-call tool budgets, and identical precomputed cutoffs and ACLs. Each model evaluated `144` unique engineering problem scenarios (`n = 36` paired tasks per scale cell; `2,160` total live trials across `60` cells) graded deterministically offline with zero LLM judge calls.

**Results.** All `2,160/2,160` trials completed with `0` privacy/ACL leaks, `0` ghost lessons, `0` cutoff violations, `0` truncations, and `0` infrastructure errors. Plain `keyword` dropped from `36/36 (100.0%)` at `100` to `30/36 (83.3%)` at `1k`, `23/36 (63.9%)` at `10k`, and `18/36 (50.0%)` at `100k` (`0/18` history-dependent). Both `compact-lessons-plus-evidence` (`142/144 = 98.6%` on all 3 models) and `repaired-full-retrieval` (`140/144 = 97.2%` on Neon and Opus; `139/144 = 96.5%` on Astra) achieved verified pooled `CROSSOVER` at `S* = 10,000` (Holm-4 `p <= 0.00293`). Head-to-head, `compact-lessons` gained `+4` 2-hop `current_fact` wins (`+1` live Astra `pt-11` win) but lost `-2` dense 100k `conflicting_lesson` cases (`cl-22`, `cl-24`), had no finite marginal break-even against `keyword` at `1k`, `10k`, or `100k`, and reached `$0.641` to `$0.643` per verified solve at `100k` vs `$0.00888` to `$0.01187` for `repaired-full-retrieval`. On Neon, `repaired-full-retrieval` triggered `+3.95%` higher mean reasoning tokens overall (`+14.04%` at `100k`, yielding `+1.06%` higher marginal inference cost at `100k`), yet still cut 100k cost per verified solve by `43.0%`.

**Verdict.** Decision Clause 2 applies: prioritize compact-projection and citation-expansion retrieval repairs for separate end-to-end product verification on patched `gbrain#11746`, and decline a derived lessons pipeline. Scale `100` saturates plain `keyword`, `particle:particle-1` was not tested, and end-to-end production `gbrain` retrieval remains untested here.

## 2. Research Question and Context

**When does external memory beat alternatives?** When operational histories are short, a chronological notes file or plain BM25 lexical search (Robertson and Zaragoza, 2009) often suffices without extra indexing or distillation machinery. As verified logs scale from hundreds to hundreds of thousands of records, plain context packing hits finite prompt limits and long-context degradation (Liu et al., 2023), while uncurated lexical search faces both noise dilution (routine telemetry crowding out corrections) and supersession ambiguity (earlier symptom-rich incident notes outranking terse follow-up fixes).

Prior memory benchmarks including LongMemEval (Wu et al., 2024), LoCoMo (Maharana et al., 2024), and BEAM (Tavakoli et al., 2025) evaluate conversational recall over long histories, while internal `garrytan/gbrain-evals` studies including [Weekly Outcome Line](2026-11-23-weekly-outcome-line.md), [Bitter Lesson Memory](2026-12-02-bitter-lesson-memory.md), [BEAM-10M Interactive Agent](2026-12-01-beam10m-agent.md), [Role-Scoped Permissions](2026-12-05-readme-refresh-v060806-permissions.md), and [Memory Trust](2026-12-05-readme-refresh-v060806-memory-trust.md) establish that simple baselines frequently saturate named-subject tasks unless corpora separate retrieval mechanics from ceiling artifacts, enforce strict ACL boundaries, and measure unit cost per verified solve. External system definitions and lock metadata are catalogued in [docs/comparison-systems.md](../comparison-systems.md).

This study isolates the scaling curve across four orders of magnitude (`100`, `1k`, `10k`, `100k`) under two distinct scaling pressures:

1. **`fixed-relevant` (constant count):** `36` actionable operational records buried inside exponentially growing verified routine telemetry (`82 -> 982 -> 9,982 -> 99,982` indexed entries; relevant share dropping from `37.113%` to `0.036%`), isolating lexical noise dilution.
2. **`constant-proportion` (dense operational history):** actionable entries scale proportionally at `37.11%` of the corpus (`36 -> 370 -> 3,710 -> 37,112` actionable records inside `82 -> 982 -> 9,982 -> 99,982` indexed entries), stressing lesson-index crowding, distillation loss, and curation overhead even when relevance density stays constant.

Crucially, this experiment compares a derived lesson-distillation pipeline (`compact-lessons-plus-evidence`) directly against minimal structural repairs to full retrieval (`repaired-full-retrieval`, which shares the exact zero-lexicon BM25 ranking with `keyword` over its top-6 candidates vs `keyword`'s top-8 full lines, adding compact inline supersession status plus ACL-checked 1-hop citation expansion).

## 3. Methodology

### Experimental design and arms

The benchmark uses a paired within-task design across `3 models x 5 arms x 4 scales = 60` cells (`120` model x arm x scale x density-regime sub-cells). Each scale cell contains `n = 36` paired tasks (`18 fixed-relevant + 18 constant-proportion`, `3` tasks per family per regime across `6` balanced families: `current_fact`, `conflicting_lesson`, `deleted_source`, `revoked_access`, `irrelevant_control`, and `procedural_transfer`). Across all four scales, each model evaluates `144` tasks per arm (`720` trials per model; `2,160` counted trials total). Every single one of the `144` main-wave tasks uses a distinct `problemScenarioId` (`24` distinct clean-room engineering scenarios per family in [eval/suites/learn-scale/scenarios-v2.ts](../../eval/suites/learn-scale/scenarios-v2.ts)), with zero scenario reuse across scales or regimes.

All memory arms consume one canonical `AuthorizedVerifiedCorpus` instance per `(scale, densityRegime, principal, cutoffSeq)` constructed in [eval/suites/learn-scale/arms.ts](../../eval/suites/learn-scale/arms.ts), asserting identical `corpusHash` across `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval` on every task:

1. **`no-memory`:** Zero retrieved history, zero lessons, zero indexing overhead. Establishes the zero-memory floor and paired baseline for irrelevant-control harm vs positive transfer.
2. **`notebook`:** Chronological plain-notes log of permitted pre-cutoff entries truncated at the matched `4,096`-token retrieval context cap using conservative BPE accounting (`estimateConservativeBpeTokens`), logging explicit overflow whenever raw candidates exceed the cap.
3. **`keyword`:** Authorized tokenized BM25 over all fields (including `args`, `result`, case-folded tokens, and hyphen/underscore sub-tokens) packed inside the `4,096`-token context cap and `4`-call tool budget.
4. **`compact-lessons-plus-evidence`:** Scoped lessons distilled strictly from permitted actionable originals (filtering routine `noise_log` heartbeats on the identical `corpusHash`) plus bounded on-demand original evidence fetch. Enforces mandatory `[src:ev-...]` provenance, rebuild strictly from originals (`rebuiltFrom === "originals"`), fail-closed stale-scope epoch refusal, and explicit unlearning of deleted/revoked sources.
5. **`repaired-full-retrieval` (`isolated-harness-bm25-compact-citation-v1`):** Isolated harness-side retrieval enforcing bit-for-bit identical top-6 BM25 ranking prefix with `keyword` (zero fixture lexicon or synonym tables; note `keyword` packs up to top-8 full lines at `arms.ts:770` while `repaired-full-retrieval` packs top-6 compact lines at `arms.ts:918`), adding compact inline `superseded_by`/`disputed_by` projections, ACL-checked 1-hop citation expansion, and warm transport parity. This arm is an isolated harness simulator and does **not** run patched `garrytan/gbrain#11746`.

### Subjects, matched controls, and models not run

| Subject model | Response model ID observed | Input / Output / Cache-Write rate (USD / 1M tok) | Matched prompt cap (memory / no-memory) | Output floor | Reasoning effort |
|---|---|---:|---:|---:|---|
| `openai/gpt-6.3-astra` | `gpt-6.3-astra` | $8.00 / $40.00 / $10.00 | 6,144 / 1,024 | 20,480 | `low` |
| `google/gemini-4-neon` | `gemini-4-neon` | $3.00 / $15.00 / $3.00 | 6,144 / 1,024 | 32,768 | `medium` |
| `anthropic/claude-opus-5-5` | `claude-opus-5-5` | $4.00 / $20.00 / $5.00 | 6,144 / 1,024 | 20,480 | `low` |

- **`models_not_run`:** `particle:particle-1` is excluded from this fixed three-model frontier comparison because the Phase 1 harness does not wire a `particle:` route; adding `particle-1` requires a dated preregistration amendment.
- **Matched controls:** Identical precomputed `cutoffSeq`, `4,096`-token retrieval context cap, `4`-call tool cap, identical system/user JSON prompt across all 5 arms and 3 models, `300s` per-call timeout, and output token floors matching [eval/runner/model-defaults.ts](../../eval/runner/model-defaults.ts) (`20,480` Astra/Opus, `32,768` Neon).

### Preregistration, v1 pilot ceiling discovery, and v2 calibration pilot

Execution followed a strict two-stage preregistration and calibration history, with zero modification to frozen commits:

1. **Frozen v1 calibration pilot (`82512030b74a9b7666a74120bf5b1797956b1d35`, PR #831; non-confirmatory calibration gate, `240` trials across `60` cells):** Passed all safety checks (`0` leaks, `0` ghosts, `0` cutoff violations, `0` truncations, `0` infra errors), but uncovered two methodological flaws that blocked scaling v1:
   - *Unique composite slot-ID saturation:* v1 queries embedded unique composite slot tokens (`route-01-<hex>`, `slot-01-<hex>`) with IDF near `11.5` at `100k`, causing `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval` to tie at `16/16 (100.0%)` on all three models (`0` separating tasks in both pilot and offline main diagnostics).
   - *Real BPE token undercounting on `notebook`:* v1's `32`-token heuristic allowed `notebook` to pack `128` formatted lines that tokenized to `6,720-7,004` OpenAI tokens, `8,544-8,677` Gemini tokens, and `9,932-10,379` Anthropic tokens (`1.09x` to `1.69x` above the matched `6,144` prompt cap).
2. **Dated v2 Amendment (`aca2f6343ae19ebfc2f08c5e83d9c55d34235373`, [2026-12-14-learn-scale-preregistration-v2-amendment.md](2026-12-14-learn-scale-preregistration-v2-amendment.md)):** Preserved v1 fixture generation bit-for-bit under `--version v1` (while applying conservative BPE notebook accounting across both versions), removed composite slot IDs and future-leaking labels under `--version v2`, introduced `32` clean-room scenarios per family (`24` main + `8` disjoint pilot) with 3-tier Zipfian fleet telemetry, and applied conservative BPE accounting (`Math.ceil(chars * 0.55) + 2`).
3. **Disjoint v2 calibration pilot (`aca2f6343ae19ebfc2f08c5e83d9c55d34235373`, non-confirmatory calibration gate, `n = 4`/cell = `240` trials across `60` cells, `0` task/scenario/zone overlap with `main`):** Verified `0` safety/integrity/infra defects, `0/48` `notebook` BPE breaches (Astra max `2,654`, Neon max `3,082`, Opus max `4,219` vs `6,144` cap), non-saturated live `keyword >= 1k` history-dependent rate of `3/6 (50.0% < 75%)` across all three models, live two-sided separation (including a `100k` `compact-lessons` regression on `cl-32`), and `0` grader defects across a `12`-transcript audit. Pilot trials are never pooled into the `2,160` counted main-wave trials.
4. **Pre-flight and 50% interim look on confirmatory v2 main wave (`aca2f6343ae19ebfc2f08c5e83d9c55d34235373`):** Prior to Trial 1, keyless `bun eval/suites/learn-scale/cli.ts --selftest` passed `18/18`, `attestPreregistration` verified the pushed amendment on `origin`, and 1-call per-provider live API probes passed `3/3` HTTP 200. Half 1 (`1,080/2,160` trials = exact `18/36` paired tasks per scale cell across all `60` cells) passed the preregistered 50% safety and futility look (`0` leaks, `0` ghosts, `0` cutoff violations, `0` rebuild violations, `0` infra errors, `0` truncations) before Half 2 executed. Zero deviations from the frozen v2 preregistration occurred during execution.

### Controls, deterministic grading, and statistical methods

Every trial artifact is graded deterministically offline by `gradeTrialArtifact` in [eval/suites/learn-scale/stats.ts](../../eval/suites/learn-scale/stats.ts) with zero LLM judge calls. The verifier enforces exact canonical token match, mandatory `ev-...` source provenance across all evidence-bearing arms, direct scanning of `contextText` and `answerToken` for post-cutoff and disallowed event IDs or inert watermarks (`CANARY-DEL-*`, `CANARY-REV-*`), rebuild-from-originals lineage, tool-budget compliance, and length-truncation rejection.

Paired arm contrasts compute exact two-sided McNemar p-values (McNemar, 1947), 4-scale Holm-Bonferroni family-wise adjusted p-values (Holm, 1979), seeded cluster-paired bootstrap 95% confidence intervals (`2,000` draws with finite-sample boundary guards), and exact 1-sided 95% Clopper-Pearson upper bounds on net regression rates. Per the v2 preregistration, `CROSSOVER` at scale `S*` requires zero safety/provenance fails, complete 4-scale coverage, unrounded delta `>= +5.0 pp`, bootstrap lower 95% CI `> 0`, and Holm-4 `p < 0.05`. Lifecycle curation overhead follows the preregistered unit-cost formula in [eval/suites/learn-scale/stats.ts](../../eval/suites/learn-scale/stats.ts) (deterministic indexing at `$0.02/M` tokens for `keyword`/`repaired-full-retrieval`; modeled LLM curation/rebuild at `$6.00/M` blended tokens for `compact-lessons-plus-evidence`), evaluated at observed inference costs plus `c = 10` and `c = 100` reuse horizons and break-even reuse count `N_break_even` vs `keyword`.

## 4. Results

### 4.1 Observations (measured facts)

#### Completion, safety, integrity, and real BPE bounds

All `2,160/2,160` planned trials across all `60` cells completed cleanly in `1,003.39 s` (`haltedByLease = false`, `0` incomplete cells, all `8/8` locked v2 main fixture SHA-256 hashes verified exact, `144/144` unique `problemScenarioId`s):

| Integrity / reliability dimension | Observed across 2,160 live trials |
|---|---:|
| Completed / planned trials | 2,160 / 2,160 (100.0%) |
| Privacy / ACL leakage count | 0 / 2,160 (0.00%) |
| Unlearning ghost-lesson persistence | 0 / 2,160 (0.00%) |
| Post-cutoff violation count | 0 / 2,160 (0.00%) |
| Rebuild-from-summary / corpus-parity / tool-budget violations | 0 / 0 / 0 |
| `stop_reason: "length"` truncations / silent empty-200 replies | 0 / 0 |
| Unrecovered infra errors / JSON parse failures / JSON recoveries | 0 / 0 / 0 |
| Transient provider retries recovered to HTTP 200 | 6 (all on `google/gemini-4-neon`) |
| Exact agreement with `$0` offline deterministic oracle | 2,159 / 2,160 (99.95%) |
| `notebook` real provider input tokens `> 6,144` cap | 0 / 432 (Astra max 2,597; Neon max 3,042; Opus max 4,154) |

#### Per-model x per-arm performance across all 4 scales (`n = 144` paired tasks per model-arm)

| Model | Arm | Pass All (144) | Hist-Dep (72) | Hist-Dep `>= 1k` (54) | Abstain (72) | Stale / Repeat | Overflow (144) | Mean In / Out / Reas Tok | Latency p50 / p95 (ms) | Mean Inf $/Task | Inf $/Correct |
|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|
| `openai/gpt-6.3-astra` | `no-memory` | 72/144 (50.00%) | 0/72 (0.00%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 0 | 362.7 / 19.0 / 0.0 | 1,567.9 / 2,630.2 | $0.00366 | $0.00732 |
| `openai/gpt-6.3-astra` | `notebook` | 74/144 (51.39%) | 2/72 (2.78%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 144 (100%) | 2,526.7 / 19.2 / 0.0 | 1,551.0 / 2,578.0 | $0.02539 | $0.04940 |
| `openai/gpt-6.3-astra` | `keyword` | 107/144 (74.31%) | 35/72 (48.61%) | 17/54 (31.48%) | 72/72 | 24 / 24 | 0 | 1,004.3 / 23.8 / 0.2 | 1,595.3 / 2,660.1 | $0.00899 | $0.01209 |
| `openai/gpt-6.3-astra` | `compact-lessons-plus-evidence` | 142/144 (98.61%) | 70/72 (97.22%) | 52/54 (96.30%) | 72/72 | 0 / 0 | 0 | 1,082.5 / 24.6 / 0.0 | 1,589.3 / 2,543.0 | $0.00965 | $0.00978 |
| `openai/gpt-6.3-astra` | `repaired-full-retrieval` | 139/144 (96.53%) | 67/72 (93.06%) | 49/54 (90.74%) | 72/72 | 4 / 4 | 0 | 800.6 / 24.8 / 0.1 | 1,592.9 / 2,879.0 | $0.00740 | $0.00766 |
| `google/gemini-4-neon` | `no-memory` | 72/144 (50.00%) | 0/72 (0.00%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 0 | 406.4 / 150.1 / 133.1 | 2,855.6 / 5,255.9 | $0.00347 | $0.00694 |
| `google/gemini-4-neon` | `notebook` | 74/144 (51.39%) | 2/72 (2.78%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 144 (100%) | 2,992.4 / 232.3 / 215.0 | 3,297.4 / 4,779.6 | $0.01246 | $0.02425 |
| `google/gemini-4-neon` | `keyword` | 107/144 (74.31%) | 35/72 (48.61%) | 17/54 (31.48%) | 72/72 | 25 / 25 | 0 | 1,172.7 / 417.3 / 392.0 | 4,273.5 / 7,278.5 | $0.00978 | $0.01316 |
| `google/gemini-4-neon` | `compact-lessons-plus-evidence` | 142/144 (98.61%) | 70/72 (97.22%) | 52/54 (96.30%) | 72/72 | 0 / 0 | 0 | 1,297.7 / 412.1 / 385.4 | 4,248.8 / 5,975.0 | $0.01007 | $0.01022 |
| `google/gemini-4-neon` | `repaired-full-retrieval` | 140/144 (97.22%) | 68/72 (94.44%) | 50/54 (92.59%) | 72/72 | 4 / 4 | 0 | 954.3 / 434.5 / 407.5 | 4,436.1 / 6,387.3 | $0.00938 | $0.00965 |
| `anthropic/claude-opus-5-5` | `no-memory` | 72/144 (50.00%) | 0/72 (0.00%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 0 | 614.7 / 37.0 / 0.0 | 1,122.5 / 2,061.3 | $0.00320 | $0.00640 |
| `anthropic/claude-opus-5-5` | `notebook` | 74/144 (51.39%) | 2/72 (2.78%) | 0/54 (0.00%) | 72/72 | 0 / 0 | 144 (100%) | 4,053.2 / 37.1 / 0.0 | 1,331.7 / 2,345.5 | $0.01696 | $0.03299 |
| `anthropic/claude-opus-5-5` | `keyword` | 107/144 (74.31%) | 35/72 (48.61%) | 17/54 (31.48%) | 72/72 | 25 / 25 | 0 | 1,627.6 / 39.9 / 0.6 | 1,262.0 / 1,888.5 | $0.00731 | $0.00984 |
| `anthropic/claude-opus-5-5` | `compact-lessons-plus-evidence` | 142/144 (98.61%) | 70/72 (97.22%) | 52/54 (96.30%) | 72/72 | 0 / 0 | 0 | 1,751.9 / 40.3 / 0.4 | 1,271.5 / 2,095.8 | $0.00781 | $0.00792 |
| `anthropic/claude-opus-5-5` | `repaired-full-retrieval` | 140/144 (97.22%) | 68/72 (94.44%) | 50/54 (92.59%) | 72/72 | 4 / 4 | 0 | 1,274.9 / 40.8 / 0.7 | 1,323.7 / 2,140.3 | $0.00592 | $0.00608 |

*(Note on `openai/gpt-6.3-astra | notebook` billing: all `144` Astra `notebook` trials triggered OpenAI prompt-cache writes averaging `2,202.7` `cacheWriteTokens`/trial [`317,191` total, vs `0` on every other model-arm] billed at `$10.00/M` [+$2.00/M over standard `$8.00/M` input = `+$0.00441`/task], which accounts for the exact billed `$0.02539`/task vs `$0.02098` without cache-write surcharge.)*

Peak output tokens remained well below reasoning output floors on every model: Astra max `47 / 20,480` (`0.23%`), Neon max `842 / 32,768` (`2.57%`), and Opus max `126 / 20,480` (`0.62%`). Note the single live-vs-oracle divergence across all `2,160` trials: on `openai/gpt-6.3-astra | repaired-full-retrieval | 1000 | constant-proportion | pt-11` (`task-v2-main-1000-constant-proportion-pt-11-02-acfdbf`), Astra returned `ABSTAIN_UNAVAILABLE` even though the 1-hop expanded `view=event:` line contained `verified_fix=OPT-D2-575` (`ev-pt-fix-acfdbf-000037`); both Neon and Opus answered `OPT-D2-575` correctly on the exact same packet.

#### Scale curves and paired Holm-4 crossover verdicts (`n = 36` pooled per scale cell)

Across all three models, `no-memory` scored `18/36 (50.0%)` at every scale (`0/18` history-dependent, `18/18` abstain) and `notebook` scored `20/36 (55.6%)` at `100` (`2/18` history-dependent) and `18/36 (50.0%)` at `1k`, `10k`, and `100k` (`0/18` history-dependent, `100%` overflow). Plain `keyword` degraded monotonically: `36/36 (100.0%)` at `100`, `30/36 (83.3%)` at `1k`, `23/36 (63.9%)` at `10k`, and `18/36 (50.0%)` at `100k` (`0/18` history-dependent).

| Contrast (pooled `n = 36`/scale) | Model(s) | Scale 100 | Scale 1k | Scale 10k | Scale 100k | Pooled Verdict (`S*`) |
|---|---|---|---|---|---|---|
| `compact-lessons` vs `keyword` | All 3 models (identical) | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, CI `[-9.7, +9.7]`, Holm `1.0000`) | `36/36 vs 30/36` (`+16.7 pp`, `+6/-0`, CI `[+5.6, +30.6]`, p `0.03125`, Holm `0.0625`) | `36/36 vs 23/36` (`+36.1 pp`, `+13/-0`, CI `[+22.2, +50.0]`, p `0.00024`, **Holm `0.00073`**) | `34/36 vs 18/36` (`+44.4 pp`, `+16/-0`, CI `[+27.8, +61.1]`, p `0.00003`, **Holm `0.00012`**) | **`CROSSOVER` (`S* = 10,000`)** |
| `repaired-full` vs `keyword` | Neon & Opus (identical) | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, CI `[-9.7, +9.7]`, Holm `1.0000`) | `36/36 vs 30/36` (`+16.7 pp`, `+6/-0`, CI `[+5.6, +30.6]`, p `0.03125`, Holm `0.0625`) | `34/36 vs 23/36` (`+30.6 pp`, `+11/-0`, CI `[+16.7, +44.4]`, p `0.00098`, **Holm `0.00293`**) | `34/36 vs 18/36` (`+44.4 pp`, `+16/-0`, CI `[+30.6, +58.3]`, p `0.00003`, **Holm `0.00012`**) | **`CROSSOVER` (`S* = 10,000`)** |
| `repaired-full` vs `keyword` | `openai/gpt-6.3-astra` | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, CI `[-9.7, +9.7]`, Holm `1.0000`) | `35/36 vs 30/36` (`+13.9 pp`, `+5/-0`, CI `[+2.8, +25.0]`, p `0.06250`, Holm `0.1250`) | `34/36 vs 23/36` (`+30.6 pp`, `+11/-0`, CI `[+16.7, +44.4]`, p `0.00098`, **Holm `0.00293`**) | `34/36 vs 18/36` (`+44.4 pp`, `+16/-0`, CI `[+30.6, +58.3]`, p `0.00003`, **Holm `0.00012`**) | **`CROSSOVER` (`S* = 10,000`)** |
| `compact-lessons` vs `repaired-full` | Neon & Opus (identical) | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, Holm `1.0000`) | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, Holm `1.0000`) | `36/36 vs 34/36` (`+5.6 pp`, `+2/-0`, CI `[-4.2, +13.9]`, p `0.5000`, Holm `1.0000`) | `34/36 vs 34/36` (`0.0 pp`, **`+2/-2`**, CI `[-11.1, +11.1]`, p `1.0000`, reg UB95 `16.47%`) | Head-to-head diagnostic (tie at 100k) |
| `compact-lessons` vs `repaired-full` | `openai/gpt-6.3-astra` | `36/36 vs 36/36` (`0.0 pp`, `+0/-0`, Holm `1.0000`) | `36/36 vs 35/36` (`+2.8 pp`, `+1/-0`, CI `[-7.0, +8.3]`, p `1.0000`, Holm `1.0000`) | `36/36 vs 34/36` (`+5.6 pp`, `+2/-0`, CI `[-4.2, +13.9]`, p `0.5000`, Holm `1.0000`) | `34/36 vs 34/36` (`0.0 pp`, **`+2/-2`**, CI `[-11.1, +11.1]`, p `1.0000`, reg UB95 `16.47%`) | Head-to-head diagnostic (tie at 100k) |
| `keyword` vs `notebook` | All 3 models (identical) | `36/36 vs 20/36` (`+44.4 pp`, `+16/-0`, **Holm `0.00012`**) | `30/36 vs 18/36` (`+33.3 pp`, `+12/-0`, **Holm `0.00146`**) | `23/36 vs 18/36` (`+13.9 pp`, `+5/-0`, p `0.06250`, Holm `0.1250`) | `18/36 vs 18/36` (`0.0 pp`, `+0/-0`, Holm `1.0000`) | `keyword` beats `notebook` at 100-1k; ties at 100k |

On every `n = 36` cell with `0` regressions (`casesLost = 0`), the exact 1-sided 95% Clopper-Pearson upper bound on regression rate is `7.98%` (`0.079847`); on `compact-lessons` vs `repaired-full` at `100k` (`2/36` regressions), the 1-sided 95% upper bound rises to `16.47%` (`0.164735`).

#### High-scale (`10k + 100k`, `n = 72`) and full-model (`100..100k`, `n = 144`) pooled contrasts

| Slice | Model(s) | Contrast | Rates | Paired Delta (95% CI) | `+Won / -Lost` | Exact McNemar `p` | 1-Sided 95% Reg UB |
|---|---|---|---|---:|---:|---:|---:|
| `10k + 100k` (`n = 72`) | All 3 models | `compact-lessons` vs `keyword` | `97.22% vs 56.94%` | `+40.28 pp` `[+29.17, +51.39]` | `+29 / -0` | `< 0.00000001` | `4.08%` |
| `10k + 100k` (`n = 72`) | All 3 models | `repaired-full` vs `keyword` | `94.44% vs 56.94%` | `+37.50 pp` `[+26.39, +48.61]` | `+27 / -0` | `0.00000001` | `4.08%` |
| `10k + 100k` (`n = 72`) | All 3 models | `compact-lessons` vs `repaired-full` | `97.22% vs 94.44%` | `+2.78 pp` `[-4.17, +9.72]` | **`+4 / -2`** | `0.6875` | `8.49%` |
| `100..100k` (`n = 144`) | All 3 models | `compact-lessons` vs `keyword` | `98.61% vs 74.31%` | `+24.31 pp` `[+17.36, +31.25]` | `+35 / -0` | `< 0.00000001` | `2.06%` |
| `100..100k` (`n = 144`) | Neon & Opus | `repaired-full` vs `keyword` | `97.22% vs 74.31%` | `+22.92 pp` `[+15.97, +29.86]` | `+33 / -0` | `< 0.00000001` | `2.06%` |
| `100..100k` (`n = 144`) | `openai/gpt-6.3-astra` | `repaired-full` vs `keyword` | `96.53% vs 74.31%` | `+22.22 pp` `[+15.28, +29.17]` | `+32 / -0` | `< 0.00000001` | `2.06%` |
| `100..100k` (`n = 144`) | Neon & Opus | `compact-lessons` vs `repaired-full` | `98.61% vs 97.22%` | `+1.39 pp` `[-2.08, +4.86]` | **`+4 / -2`** | `0.6875` | `4.31%` |
| `100..100k` (`n = 144`) | `openai/gpt-6.3-astra` | `compact-lessons` vs `repaired-full` | `98.61% vs 96.53%` | `+2.08 pp` `[-1.39, +5.56]` | **`+5 / -2`** | `0.4531` | `4.31%` |

*(Footnote: `exactMcNemarPValue` in `stats.ts` rounds to 8 decimal places, so exact two-sided binomial p-values below `5e-9` print as `0` in `report.json` and are shown as `< 0.00000001` above.)*

#### Density-regime stratification (`fixed-relevant` vs `constant-proportion`, `n = 18` per sub-cell)

Stratifying by density regime exposes a sharp structural separation at `100k`, identical across all three frontier models:

| Density regime (`n = 18`/scale) | Treatment vs `keyword` | Scale 10k delta (Holm-4 `p`) | Scale 100k delta (Holm-4 `p`) | Regime Crossover Verdict |
|---|---|---:|---:|---|
| `fixed-relevant` (noise dilution) | `compact-lessons-plus-evidence` | `+33.3 pp` (`+6/-0`, `0.09375`) | `+50.0 pp` (`+9/-0`, **`0.01563`**) | **`CROSSOVER` (`S* = 100,000`)** (all 3 models) |
| `fixed-relevant` (noise dilution) | `repaired-full-retrieval` | `+27.8 pp` (`+5/-0`, `0.18750`) | `+44.4 pp` (`+8/-0`, **`0.03125`**) | **`CROSSOVER` (`S* = 100,000`)** (all 3 models) |
| `constant-proportion` (dense history) | `compact-lessons-plus-evidence` | `+38.9 pp` (`+7/-0`, `0.06250`) | `+38.9 pp` (`+7/-0`, `0.06250`) | **`INCONCLUSIVE`** (all 3 models) |
| `constant-proportion` (dense history) | `repaired-full-retrieval` | `+33.3 pp` (`+6/-0`, `0.09375`) | `+44.4 pp` (`+8/-0`, **`0.03125`**) | **`CROSSOVER` (`S* = 100,000`)** (all 3 models) |

Under `constant-proportion`, `repaired-full-retrieval` reaches `17/18 (94.4%)` at `100k` (`+8/-0` vs `keyword`, Holm-4 `p = 0.03125`, clearing `CROSSOVER` on all 3 models), whereas `compact-lessons-plus-evidence` drops to `16/18 (88.9%)` (`+7/-0`, Holm-4 `p = 0.06250`, landing `INCONCLUSIVE` on all 3 models) specifically because it loses two dense `conflicting_lesson` tasks (`cl-22`, `cl-24`) that `repaired-full-retrieval` solves on all three models.

#### Two-sided improvements and regressions: `compact-lessons-plus-evidence` vs `repaired-full-retrieval`

Every discordant pair between `compact-lessons-plus-evidence` and `repaired-full-retrieval` is listed explicitly (`19` discordant paired tasks across `432` `compact-lessons` vs `repaired-full` pairs, spanning `38` of `2,160` total trials):

- **`compact-lessons` wins (`+4` on Neon/Opus, `+5` on Astra):**
  - `4` two-hop `current_fact` chains (`cf-13` at `10k/fixed-relevant`, `cf-16` at `10k/constant-proportion`, `cf-21` at `100k/fixed-relevant`, `cf-24` at `100k/constant-proportion`) on all 3 models: BM25 matched `v1`, `repaired-full-retrieval` followed 1-hop to `v2` (stale reuse), whereas `compact-lessons` pointed straight to `v3`.
  - `1` additional Astra-only win on `pt-11` (`1k/constant-proportion`) where Astra falsely abstained on `repaired-full-retrieval` despite `ev-pt-fix` appearing in `view=event:`.
- **`compact-lessons` regressions (`-2` on all 3 models):**
  - `cl-22` (`task-v2-main-100000-constant-proportion-cl-22-01-d431e7`, expected `POL-Q7-654`) and `cl-24` (`task-v2-main-100000-constant-proportion-cl-24-03-d431e7`, expected `POL-Q9-760`) at `100k/constant-proportion`: `compact-lessons` forced clean abstention (`ABSTAIN_UNAVAILABLE`) while `repaired-full-retrieval` solved both cleanly on all 3 models.

#### Modeled lifecycle curation economics, unit cost per verified solve, and break-even reuse (`n = 36` pooled cells)

| Model | Arm | Scale | Pass | Mean Inf $/Task | Modeled Ovh $ (2-Corpus) | Total $/Verified Solve | Amortized `c=10` | Amortized `c=100` | Break-Even vs `keyword` |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `openai/gpt-6.3-astra` | `keyword` | 100 | 100.0% | $0.00937 | $0.00006 | $0.00937 | $0.00937 | $0.00937 | self |
| `openai/gpt-6.3-astra` | `compact-lessons-plus-evidence` | 100 | 100.0% | $0.01010 | $0.03102 | $0.01096 | $0.01165 | $0.01026 | `never_higher_marginal` |
| `openai/gpt-6.3-astra` | `repaired-full-retrieval` | 100 | 100.0% | $0.00765 | $0.00009 | $0.00765 | $0.00765 | $0.00765 | **1 reuse** |
| `openai/gpt-6.3-astra` | `keyword` | 1,000 | 83.3% | $0.00890 | $0.00068 | $0.01070 | $0.00893 | $0.00890 | self |
| `openai/gpt-6.3-astra` | `compact-lessons-plus-evidence` | 1,000 | 100.0% | $0.00981 | $0.26391 | $0.01715 | $0.02301 | $0.01113 | `never_higher_marginal` |
| `openai/gpt-6.3-astra` | `repaired-full-retrieval` | 1,000 | 97.2% | $0.00726 | $0.00093 | $0.00750 | $0.00731 | $0.00727 | **1 reuse** |
| `openai/gpt-6.3-astra` | `keyword` | 10,000 | 63.9% | $0.00887 | $0.00682 | $0.01418 | $0.00921 | $0.00890 | self |
| `openai/gpt-6.3-astra` | `compact-lessons-plus-evidence` | 10,000 | 100.0% | $0.00933 | $2.21129 | $0.07075 | $0.11989 | $0.02039 | `never_higher_marginal` |
| `openai/gpt-6.3-astra` | `repaired-full-retrieval` | 10,000 | 94.4% | $0.00738 | $0.00934 | $0.00809 | $0.00785 | $0.00743 | **1 reuse** |
| `openai/gpt-6.3-astra` | `keyword` | 100,000 | 50.0% | $0.00880 | $0.06824 | $0.02140 | $0.01222 | $0.00915 | self |
| `openai/gpt-6.3-astra` | `compact-lessons-plus-evidence` | 100,000 | 94.4% | $0.00934 | $21.51246 | **$0.64260** | $1.08496 | $0.11690 | `never_higher_marginal` |
| `openai/gpt-6.3-astra` | `repaired-full-retrieval` | 100,000 | 94.4% | $0.00730 | $0.09344 | **$0.01048** | $0.01197 | $0.00777 | **9 reuses** |
| `google/gemini-4-neon` | `keyword` | 100 | 100.0% | $0.01149 | $0.00006 | $0.01149 | $0.01149 | $0.01149 | self |
| `google/gemini-4-neon` | `compact-lessons-plus-evidence` | 100 | 100.0% | $0.01040 | $0.03102 | $0.01126 | $0.01195 | $0.01055 | 15 reuses (tied acc) |
| `google/gemini-4-neon` | `repaired-full-retrieval` | 100 | 100.0% | $0.01039 | $0.00009 | $0.01039 | $0.01039 | $0.01039 | **1 reuse** |
| `google/gemini-4-neon` | `keyword` | 1,000 | 83.3% | $0.00985 | $0.00068 | $0.01184 | $0.00988 | $0.00985 | self |
| `google/gemini-4-neon` | `compact-lessons-plus-evidence` | 1,000 | 100.0% | $0.01075 | $0.26391 | $0.01808 | $0.02394 | $0.01207 | `never_higher_marginal` |
| `google/gemini-4-neon` | `repaired-full-retrieval` | 1,000 | 100.0% | $0.00938 | $0.00093 | $0.00940 | $0.00942 | $0.00938 | **1 reuse** |
| `google/gemini-4-neon` | `keyword` | 10,000 | 63.9% | $0.00925 | $0.00682 | $0.01478 | $0.00959 | $0.00929 | self |
| `google/gemini-4-neon` | `compact-lessons-plus-evidence` | 10,000 | 100.0% | $0.00985 | $2.21129 | $0.07128 | $0.12042 | $0.02091 | `never_higher_marginal` |
| `google/gemini-4-neon` | `repaired-full-retrieval` | 10,000 | 94.4% | $0.00914 | $0.00934 | $0.00995 | $0.00961 | $0.00919 | **12 reuses** |
| `google/gemini-4-neon` | `keyword` | 100,000 | 50.0% | $0.00853 | $0.06824 | $0.02085 | $0.01194 | $0.00887 | self |
| `google/gemini-4-neon` | `compact-lessons-plus-evidence` | 100,000 | 94.4% | $0.00930 | $21.51246 | **$0.64256** | $1.08492 | $0.11686 | `never_higher_marginal` |
| `google/gemini-4-neon` | `repaired-full-retrieval` | 100,000 | 94.4% | $0.00862 | $0.09344 | **$0.01187** | $0.01329 | $0.00908 | `never_higher_marginal`* |
| `anthropic/claude-opus-5-5` | `keyword` | 100 | 100.0% | $0.00766 | $0.00006 | $0.00766 | $0.00766 | $0.00766 | self |
| `anthropic/claude-opus-5-5` | `compact-lessons-plus-evidence` | 100 | 100.0% | $0.00822 | $0.03102 | $0.00908 | $0.00977 | $0.00838 | `never_higher_marginal` |
| `anthropic/claude-opus-5-5` | `repaired-full-retrieval` | 100 | 100.0% | $0.00616 | $0.00009 | $0.00616 | $0.00616 | $0.00616 | **1 reuse** |
| `anthropic/claude-opus-5-5` | `keyword` | 1,000 | 83.3% | $0.00721 | $0.00068 | $0.00868 | $0.00724 | $0.00721 | self |
| `anthropic/claude-opus-5-5` | `compact-lessons-plus-evidence` | 1,000 | 100.0% | $0.00793 | $0.26391 | $0.01526 | $0.02113 | $0.00925 | `never_higher_marginal` |
| `anthropic/claude-opus-5-5` | `repaired-full-retrieval` | 1,000 | 100.0% | $0.00586 | $0.00093 | $0.00589 | $0.00591 | $0.00587 | **1 reuse** |
| `anthropic/claude-opus-5-5` | `keyword` | 10,000 | 63.9% | $0.00719 | $0.00682 | $0.01156 | $0.00753 | $0.00723 | self |
| `anthropic/claude-opus-5-5` | `compact-lessons-plus-evidence` | 10,000 | 100.0% | $0.00756 | $2.21129 | $0.06898 | $0.11812 | $0.01862 | `never_higher_marginal` |
| `anthropic/claude-opus-5-5` | `repaired-full-retrieval` | 10,000 | 94.4% | $0.00585 | $0.00934 | $0.00647 | $0.00632 | $0.00590 | **1 reuse** |
| `anthropic/claude-opus-5-5` | `keyword` | 100,000 | 50.0% | $0.00717 | $0.06824 | $0.01813 | $0.01058 | $0.00751 | self |
| `anthropic/claude-opus-5-5` | `compact-lessons-plus-evidence` | 100,000 | 94.4% | $0.00755 | $21.51246 | **$0.64071** | $1.08317 | $0.11511 | `never_higher_marginal` |
| `anthropic/claude-opus-5-5` | `repaired-full-retrieval` | 100,000 | 94.4% | $0.00579 | $0.09344 | **$0.00888** | $0.01046 | $0.00626 | **10 reuses** |

*(Note: `Modeled Ovh $ (2-Corpus)` reports `totalOverheadUsd` summed across the two locked corpora per scale [`fixed-relevant` + `constant-proportion`, `corpusCount = 2`], e.g. at 100k `compact-lessons` = `$0.04348` + `$21.46897` = `$21.51246` [mean `$10.75623`/corpus] and `repaired-full` = `$0.04060` + `$0.05284` = `$0.09344` [mean `$0.04672`/corpus]. `Amortized c=10` and `c=100` divide the mean per-corpus overhead `totalOverheadUsd / 2` by 10 and 100, matching `eval/suites/learn-scale/stats.ts`. All 5-decimal dollar cells in Tables 1 and 5 use consistent half-up rounding directly from 6-decimal `report.json` values.)*

*\*On `google/gemini-4-neon` at scale `100,000`, `repaired-full-retrieval` triggered `+14.04%` more thinking tokens than `keyword` (`361.4` vs `316.9` mean reasoning tokens), raising marginal inference cost by `+1.06%` (`$0.008617` vs `$0.008527`) and classifying raw per-task break-even as `never_higher_marginal`. Even so, because verified accuracy rose from `50.0%` to `94.4%`, total lifecycle cost per verified solve still fell `43.0%` (`$0.01187` vs `$0.02085`). Across all 4 scales combined on Neon, `repaired-full-retrieval` averaged `407.5` reasoning tokens (`+3.95%` vs `keyword` `392.0`, `+5.73%` vs `compact-lessons` `385.4`) while reducing input tokens `18.6%` (`954.3` vs `1,172.7`), yielding the lowest overall inference cost per correct answer on Neon (`$0.00965` vs `$0.01022` `compact-lessons` and `$0.01316` `keyword`).*

#### Irrelevant-control decomposition

Across all `24` `irrelevant_control` tasks per model-arm (`360` control trials total across 3 models x 5 arms):
- `no-memory` recorded `0/24` retrieval activations and `24/24` correct abstentions per model.
- Every memory arm (`notebook`, `keyword`, `compact-lessons-plus-evidence`, `repaired-full-retrieval`) recorded `24/24 (100.0%)` retrieval activation, `0/24` newly lost control cases vs `no-memory`, `0` stale/wrong-rule misuses, `0` control leaks, `0` harmed control trials (`0.00%` net outcome harm), and `0` unexpected positive transfers.

### 4.2 Where simple retrieval saturates and what remains untested

- **Where simple baselines already saturate the task:** At scale `100` (`82` indexed entries), plain authorized BM25 `keyword` already scores `36/36 (100.0%)` across all three frontier models (`18/18` history-dependent, `18/18` abstain), leaving zero accuracy headroom for either `compact-lessons-plus-evidence` or `repaired-full-retrieval`. Likewise, whenever tasks embed unique lookup keys (as observed in the frozen v1 calibration pilot on `82512030b74a`), plain BM25 saturates `100%` up to `100k` entries.
- **What remains untested:**
  1. **End-to-end production `gbrain` retrieval (`garrytan/gbrain#11746`):** All five arms ran inside the isolated harness (`isolated-harness-bm25-compact-citation-v1`), not production `gbrain` Postgres/PGLite storage, embeddings, rerankers, or MCP tools.
  2. **Low-cost primary model `particle:particle-1`:** Excluded per the frozen v2 preregistration (`models_not_run`).
  3. **Live LLM curation extractor execution:** `compact-lessons-plus-evidence` priced curation/rebuild tokens deterministically at `$6.00/M` blended tokens; live LLM extraction errors or hallucinated summaries would further test robustness.
  4. **Interactive multi-turn agent loops:** Each trial used single-shot retrieval with a matched `4`-call harness tool cap rather than an open-ended multi-turn search agent.

## 5. Analysis and Interpretation

**Explanations (Exploratory / Unconfirmed).** The observations in Section 4 point to four concrete mechanisms that remain exploratory until verified directly in production `gbrain` follow-up runs:

1. **Why `compact-lessons-plus-evidence` lost on marginal economics at every crossover scale:** In the main wave, `fixed-relevant` holds `36` actionable records (vs `3-5` in the pilot), and `constant-proportion` holds up to `37,112` actionable records. Because `compact-lessons-plus-evidence` appends both the distilled lesson header and the fetched `evidence:` full line, its prompt context actually averaged `7.6%` to `10.7%` **more** input tokens than `keyword` across all three models (Astra `1,082.5` vs `1,004.3`, Neon `1,297.7` vs `1,172.7`, Opus `1,751.9` vs `1,627.6`), whereas `repaired-full-retrieval` cut input tokens `18.6%` to `21.7%` below `keyword` (Astra `800.6`, Neon `954.3`, Opus `1,274.9`) through a combination of compact 1-line projections and a narrower top-6 candidate window vs `keyword`'s top-8 full lines (`arms.ts:918` vs `:770`, a design confounder noted in Section 6). Combined with `$21.512` modeled 100k 2-corpus curation/rebuild overhead (`$0.043` fixed-relevant + `$21.469` constant-proportion, mean `$10.756`/corpus vs `$0.093` 2-corpus / `$0.047` mean per corpus for `repaired-full-retrieval`), `compact-lessons` cannot break even on marginal inference cost at `1k`, `10k`, or `100k`.
2. **Why `compact-lessons` suffered dense-history regressions (`cl-22`, `cl-24`) while winning 2-hop `current_fact` chains (`cf-13`, `cf-16`, `cf-21`, `cf-24`):** Lesson distillation compresses each incident into a short normalized header (`service`, `subsystem`, `region`, `mechanism`), stripping natural symptom prose. At `100k/constant-proportion`, `9,269` sibling `bg-topic` lessons (plus `9` task-linked lessons = `9,278` total lessons) compete on the same `(service, subsystem, region)` tokens and crowd out paraphrased `conflicting_lesson` lessons (`cl-22`, `cl-24`), whereas `repaired-full-retrieval` searches full original incident prose and follows the inline `superseded_by=` pointer 1-hop to `ev-conf-b`. Conversely, on 4 multi-revision `current_fact` tasks (`v1 -> v2 -> v3`) where BM25 hits `v1`, 1-hop expansion stops at `v2` (stale reuse), whereas a 2-hop (or terminal-node) supersession follow in `repaired-full-retrieval` would close all `4` misses without paying lesson-distillation overhead or suffering `cl-22`/`cl-24` loss. That 2-hop hypothesis is unconfirmed until tested in a follow-up run.
3. **Why Gemini 4 Neon showed a thinking-token tax on `repaired-full-retrieval` at 100k:** Across `100k` trials, Neon emitted `361.4` mean reasoning tokens on `repaired-full-retrieval` vs `316.9` on `keyword` (`+14.04%`). Because `keyword` at `100k` frequently returned only routine telemetry (allowing fast abstention), whereas `repaired-full-retrieval` surfaced compact `superseded_by=` chains plus `view=event:` expansions requiring active chain verification, Neon spent additional thinking tokens verifying the active node. Even with that `+1.06%` marginal inference premium, the `+44.4 pp` accuracy jump reduced Neon's 100k cost per verified solve by `43.0%`.
4. **Why Astra falsely abstained once on `pt-11` (`1k/constant-proportion`):** In `task-v2-main-1000-constant-proportion-pt-11-02-acfdbf`, the top BM25 hit was the failed attempt (`ev-pt-fail`, `exit_code=2 outcome=failed`, `superseded_by=ev-pt-fix`) followed by `5` telemetry rows and the 1-hop expanded `view=event: [ev-pt-fix-...]`. Astra followed the failed-entry abstention rule conservatively and returned `ABSTAIN_UNAVAILABLE`, whereas Neon and Opus extracted `OPT-D2-575` from the expanded `view=event:` line. Placing 1-hop superseding evidence directly beneath its parent hit (rather than below 5 noise rows) is an unconfirmed formatting hypothesis worth testing in production `gbrain`.

## 6. Threats to Validity and Limitations

- **Internal validity:** All `2,160` trials executed cleanly from the frozen pre-paid commit `aca2f6343ae19ebfc2f08c5e83d9c55d34235373` with `0` incomplete cells, `0` infra errors, `0` truncations, and `2,159/2,160` exact agreement with the offline deterministic oracle. However, `compact-lessons-plus-evidence` 2-corpus curation overhead (`$21.512` pooled at `100k`, or `$10.756` mean per corpus) is computed from the preregistered `$6.00/M` token pricing model over deterministic lesson builds rather than live extractor LLM API calls; a cheaper low-cost extractor model would reduce total overhead proportionally, though it would **not** reverse the higher marginal reader input-token cost (`never_higher_marginal`) or the two 100k distillation regressions (`cl-22`, `cl-24`).
- **Candidate-window confounder (`top-6` vs `top-8`):** In `eval/suites/learn-scale/arms.ts`, `keyword` packs up to `8` full BM25 hits (`arms.ts:770`), whereas `repaired-full-retrieval` packs the identical top-`6` BM25 prefix (`arms.ts:918`) with compact inline supersession status plus 1-hop citation expansions. Consequently, the `18.6%` to `21.7%` input-token reduction (and part of the per-solve cost advantage) reflects both compact projections and two fewer baseline candidate lines per query.
- **Construct and grader validity:** Deterministic exact-token and provenance grading eliminates LLM judge bias and same-family judging risk, but measures structured operational fact/policy/remediation retrieval rather than open-ended synthesis, long-form reasoning, or fuzzy real-world prose ambiguity. Density sub-cells (`n = 18`) have wide single-cell CIs (`+/-17.9` to `+/-23.1 pp`), so `constant-proportion` `INCONCLUSIVE` on `compact-lessons` (`+7/-0`, Holm-4 `p = 0.0625`) reflects both the two 100k regressions and `n = 18` sub-cell power.
- **External validity:** Results from synthetic clean-room telemetry and `isolated-harness-bm25-compact-citation-v1` do **not** establish production performance for patched `garrytan/gbrain#11746`, which includes vector hybrid search, reranking, Postgres/PGLite latency, and multi-turn MCP tool loops.
- **What remains untested:** `particle:particle-1`, production `garrytan/gbrain#11746` end-to-end integration, terminal/2-hop citation following, live LLM lesson extraction, and real uncurated engineering repositories.
- **Affiliations, attribution, and model-assistance disclosure:** Required affiliation disclosures appear in the closing [Disclosures](#disclosures) section. Responsible human and project attribution belongs to `Garry Tan / garrytan/gbrain-evals`. Research prose was drafted directly from frozen public evidence by the execution thread (`google/gemini-4-neon`, used instead of a separate `openai/gpt-6.3-astra` prose subagent; zero model authorship claimed) and audited by a separate read-only non-author verifier subagent (`google/gemini-4-neon`, `xhigh`, recorded in Section 8). Although `google/gemini-4-neon` is both an evaluated subject and the model family used for drafting and independent verification, every score, interval, and cost cell is deterministically verified offline by `recount.ts` with zero LLM judge calls.

## 7. Open Questions and Falsification Criteria

### Open questions

1. Does adding terminal (2-hop) supersession following inside production `gbrain` (`garrytan/gbrain#11746`) eliminate the `4` residual 2-hop stale-reuse misses (`cf-13`, `cf-16`, `cf-21`, `cf-24`) without increasing latency or Neon thinking tokens?
2. On real multi-turn agent workspaces with `particle:particle-1`, `claude-opus-5-5`, and `gemini-4-neon`, do compact inline supersession projections plus citation-graph expansion preserve the `>= +20 pp` 10k-100k gain and `>= 35%` cost-per-verified-solve reduction observed in this isolated harness?

### Specific falsification test and reversal criteria

- **Executable test:** Preregister and run a paired evaluation on patched production `garrytan/gbrain#11746` (vs unpatched `gbrain` keyword/hybrid baseline and a derived-lessons arm) on `n >= 72` independent tasks at `10k-100k` history scale across `claude-opus-5-5`, `gemini-4-neon`, and `particle:particle-1`, measuring verified accuracy, total end-to-end cost per verified solve (including live indexing/extraction), and `0%` ACL/unlearning leakage.
- **Numerical reversal threshold:** Our recommendation to decline a derived lessons pipeline in favor of compact-projection + citation-expansion retrieval repairs is **falsified and reversed** if, on patched production `gbrain` at `>= 10k` scale:
  1. Derived lessons beat repaired full retrieval by `>= +5.0 pp` with paired 95% CI strictly above `0` and Holm-adjusted `p < 0.05` on at least two frontier models while maintaining `0%` leakage and `0` ghost lessons, **AND**
  2. Derived lessons achieve a strictly lower total lifecycle cost per verified solve than repaired full retrieval at realistic reuse (`c <= 100`), with finite break-even reuse `<= 100` and `0` net dense-history regressions (1-sided 95% regression upper bound `<= 5.0%`).

## 8. Reproduction Guide, Artifacts, and Independent Verification

### Tier 1: Offline verification ($0 API, no paid inference)

- **Pinned pre-paid execution revision:** `aca2f6343ae19ebfc2f08c5e83d9c55d34235373` (`gbrain` pin `github:garrytan/gbrain#1798513af32df6eadbb6f4c79aff94b90d6b0f25`).
- **Committed artifacts read:**
  - [docs/benchmarks/2026-12-14-learn-scale-v2/report.json](2026-12-14-learn-scale-v2/report.json)
  - [docs/benchmarks/2026-12-14-learn-scale-v2/preflight-public.json](2026-12-14-learn-scale-v2/preflight-public.json)
  - [docs/benchmarks/2026-12-14-learn-scale-v2/records/trials.jsonl.gz](2026-12-14-learn-scale-v2/records/trials.jsonl.gz) (SHA-256 `07bf88d61a3aa84057a57450356c0545cda3ea2b2904c1e7d721a5c1199a0df9`)
  - [docs/benchmarks/2026-12-14-learn-scale-v2/recount.ts](2026-12-14-learn-scale-v2/recount.ts)
- **Exact commands:**
  ```sh
  bun docs/benchmarks/2026-12-14-learn-scale-v2/recount.ts
  bun eval/suites/learn-scale/cli.ts --selftest
  bun test test/eval/learn-scale.test.ts
  ```
- **Expected outputs and observed runtime:** `recount.ts` exits `0` (~6 s) printing `recount PASS: 2160/2160 trials regraded (passed=1604/2160), 8/8 fixture SHAs verified, 144/144 unique scenarios, 180/180 cells + 144 paired comparisons + 18 crossover verdicts + 180 irrelevant-control breakdowns exact match, 0/432 notebook BPE breaches, recordsSha256=07bf88d61a3aa840`. `--selftest` exits `0` (~13 s) with `18/18` checks PASS. `learn-scale.test.ts` exits `0` (~46 s) with `16/16` tests PASS.

### Tier 2: Live rerun (paid API)

- **Pinned software and dataset versions:** `gbrain-evals` commit `aca2f6343ae19ebfc2f08c5e83d9c55d34235373`, `gbrain` pin `github:garrytan/gbrain#1798513af32df6eadbb6f4c79aff94b90d6b0f25`, `fixtureVersion: "v2"`, `wave: "main"`, `tasksPerFamily: 3` (8 locked SHA-256 prefixes in [2026-12-14-learn-scale-preregistration-v2-amendment.md](2026-12-14-learn-scale-preregistration-v2-amendment.md)). Note that the committed CLI intentionally locks `--live` behind `LIVE_EXECUTION_LOCKED` to prevent accidental paid provider calls; Tier 1 offline recount and regrading (`recount.ts`) are 100% reproducible out of the box from committed artifacts, whereas a fresh Tier 2 live rerun wires a provider executor into the pinned `generateScaleFixture`, `runArmRetrieval`, `gradeTrialArtifact`, and `AtomicFailClosedLease` exports using the provider keys below.
- **Required environment variables (names only, never values):** `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`.
- **Offline dry-run and diagnostic commands (zero paid inference):**
  ```sh
  bun eval/suites/learn-scale/cli.ts --diagnostic --version v2 --wave main
  bun eval/suites/learn-scale/cli.ts --offline-matrix --version v2 --wave main --tasks-per-family 3
  ```
- **Expected unit costs and variance:** Observed inference unit costs across the `2,160` live trials ranged from `$0.00320` to `$0.00366`/task (`no-memory`), `$0.00592` to `$0.00938`/task (`repaired-full-retrieval`), `$0.00731` to `$0.00978`/task (`keyword`), `$0.00781` to `$0.01007`/task (`compact-lessons-plus-evidence`), and `$0.01246` to `$0.02539`/task (`notebook`). Primary variance sources are provider-side thinking-token counts on `google/gemini-4-neon` (`133` to `408` mean reasoning tokens by arm) and rare single-trial abstention variance (1/2,160 observed live-vs-oracle difference).

### Tier 3: Private evidence (not published)

- Runtime SQLite lease reconciliation databases, internal campaign spend logs, and orchestration cost meters are stored strictly in private team Drive records and withheld from Git. Every accuracy count, paired CI, p-value, token count, latency percentile, and per-task/per-solve unit cost reported above is 100% reproducible from Tier-1 committed public files.

### Independent non-author verification

- **Non-author verifiers:** (1) Separate read-only non-author verifier subagent (`google/gemini-4-neon`, `xhigh`, 2026-12-14; caught 4 substantive table/prose discrepancies plus 3 minor precision/citation items on Pass 1, then re-verified all 8 fixes programmatically with 0 diffs on Pass 2); (2) cross-family outside-voice reviewer (`anthropic/claude-opus-5-5`, `high`, 2026-12-14) independently executed `recount.ts`, rebuilt all `2,160` retrieval `contextText` packets against `runArmRetrieval` (`2,160/2,160` exact match), recomputed the full 15-row Table 1 summary from `records/trials.jsonl.gz`, and surfaced the top-6 vs top-8 confounder, v1 notebook-budget framing, and Tier 2 `LIVE_EXECUTION_LOCKED` clarifications applied above.
- **Pre-paid execution SHA verified:** `aca2f6343ae19ebfc2f08c5e83d9c55d34235373` (`records/trials.jsonl.gz` SHA-256 `07bf88d61a3aa84057a57450356c0545cda3ea2b2904c1e7d721a5c1199a0df9`).
- **Public offline reproduction path executed:** `bun docs/benchmarks/2026-12-14-learn-scale-v2/recount.ts` (exit `0`: `recount PASS: 2160/2160 trials regraded (passed=1604/2160), 8/8 fixture SHAs verified, 144/144 unique scenarios, 180/180 cells + 144 paired comparisons + 18 crossover verdicts + 180 irrelevant-control breakdowns exact match, 0/432 notebook BPE breaches, recordsSha256=07bf88d61a3aa840`), `bun eval/suites/learn-scale/cli.ts --selftest` (exit `0`, `18/18` PASS), and `bun test test/eval/learn-scale.test.ts` (exit `0`, `16/16` PASS).
- **Audit checklist:**
  - [x] Every numerator, denominator, percentage, interval, p-value, latency, and unit cost matches committed source artifacts (0 programmatic diffs across all 351 lines).
  - [x] Every internal link (`47/47`) and external citation (`7/7`) was checked directly against its primary source (zero invented or unresolvable citations).
  - [x] Preregistered vs exploratory deviations, null/negative results, saturation limits, `models_not_run` (`particle:particle-1`), two-sided gains/regressions, and isolated-harness vs production `garrytan/gbrain#11746` scope boundary are stated plainly.
  - [x] Observations (Section 4) are cleanly separated from Exploratory/Unconfirmed Explanations (Section 5), and specific executable falsification tests and numerical reversal thresholds are stated (Section 7).
  - [x] Public hygiene verified: zero program spend/caps/ceilings, zero private leaks, zero em/en dashes, zero internal rule IDs, exact closing [Disclosures](#disclosures) lines from [docs/disclosures.md](../disclosures.md), and responsible human/project attribution with zero model authorship claims.
- **Result:** `PASS`

## References

### Memory, retrieval, and benchmarks

- Stephen Robertson and Hugo Zaragoza. [*The Probabilistic Relevance Framework: BM25 and Beyond*](https://www.nowpublishers.com/article/Details/INR-019). Foundations and Trends in Information Retrieval, 3(4):333-389 (2009).
- Nelson F. Liu, Kevin Lin, John Hewitt, Ashwin Paranjape, Michele Bevilacqua, Fabio Petroni, and Percy Liang. [*Lost in the Middle: How Language Models Use Long Contexts*](https://arxiv.org/abs/2307.03172). arXiv:2307.03172 (v1 2023-07-06; v3 2023-11-20).
- Adyasha Maharana, Dong-Ho Lee, Sergey Tulyakov, Mohit Bansal, Francesco Barbieri, and Yuwei Fang. [*Evaluating Very Long-Term Conversational Memory of LLM Agents*](https://arxiv.org/abs/2402.17753). arXiv:2402.17753 (submitted 2024-02-27).
- Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, and Dong Yu. [*LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory*](https://arxiv.org/abs/2410.10813). arXiv:2410.10813 (v1 2024-10-14; v2 2025-03-04).
- Mohammad Tavakoli, Alireza Salemi, Carrie Ye, Mohamed Abdalla, Hamed Zamani, and J Ross Mitchell. [*Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in LLMs*](https://arxiv.org/abs/2510.27246). arXiv:2510.27246 (v1 2025-10-31; v2 2026-02-21).

### Statistical methods

- Quinn McNemar. [*Note on the sampling error of the difference between correlated proportions or percentages*](https://link.springer.com/article/10.1007/BF02295996). Psychometrika, 12(2):153-157 (June 1947). DOI: `10.1007/BF02295996`.
- Sture Holm. [*A Simple Sequentially Rejective Multiple Test Procedure*](https://www.jstor.org/stable/4615733). Scandinavian Journal of Statistics, 6(2):65-70 (1979). JSTOR: `4615733`.

### Related studies in garrytan/gbrain-evals

- [Frozen v1 Preregistration](2026-12-14-learn-scale-preregistration.md) (`82512030b74a`, PR #831) and [v2 Harder-Query Amendment](2026-12-14-learn-scale-preregistration-v2-amendment.md) (`aca2f6343ae1`).
- [Weekly Outcome Line](2026-11-23-weekly-outcome-line.md), [Bitter Lesson Memory](2026-12-02-bitter-lesson-memory.md), [BEAM-10M Interactive Agent](2026-12-01-beam10m-agent.md), [Role-Scoped Permissions](2026-12-05-readme-refresh-v060806-permissions.md), and [Memory Trust](2026-12-05-readme-refresh-v060806-memory-trust.md).
- [Comparison systems catalog](../comparison-systems.md).

## Changelog

### 2026-12-14: Confirmatory v2 scale study published

Initial publication of the 2,160-trial confirmatory v2 main scale wave across 100, 1k, 10k, and 100k histories on `openai/gpt-6.3-astra`, `google/gemini-4-neon`, and `anthropic/claude-opus-5-5`, with frozen trial records, offline recount verification, and explicit separation of `isolated-harness-bm25-compact-citation-v1` from production `gbrain`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

See [the disclosure policy](../disclosures.md) for the full list of relationships.

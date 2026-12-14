# Preregistration Amendment (v2): Harder Natural-Query Scaling Benchmark and Conservative BPE Token Accounting

Registered 2026-12-14 (amending frozen v1 preregistration [2026-12-14-learn-scale-preregistration.md](2026-12-14-learn-scale-preregistration.md) without modifying v1 in place). Tracking issue: GST-6880 (paired design ticket: GST-6879; related investigations: GST-6871, GST-6832, GST-6833). Registry entry: [preregistrations.d/learn-scale-2026-12-14-v2.json](preregistrations.d/learn-scale-2026-12-14-v2.json). Harness and keyless self-test: [eval/suites/learn-scale/cli.ts](../../eval/suites/learn-scale/cli.ts).

## Why this v2 amendment is required (frozen v1 pilot ceiling finding)

The frozen v1 protocol (committed at `82512030b74a9b7666a74120bf5b1797956b1d35` and preserved verbatim in [2026-12-14-learn-scale-preregistration.md](2026-12-14-learn-scale-preregistration.md)) passed its balanced calibration pilot (240 trials across all 60 cells, 0% leakage, 0 ghost lessons, 0 cutoff violations, 0 truncations, 0 infra errors; calibration gate only, never published as a confirmatory verdict). However, the v1 calibration pilot exposed two methodological defects that blocked scaling directly into the main wave:

1. **Ceiling saturation from unique composite slot identifiers:** Every v1 query printed a per-task composite slot token (`route-01-<hex>`, `slot-01-<hex>`, `queue-drain-01-<hex>`) with inverse document frequency near 11.5 at 100k scale. As a result, plain BM25 `keyword` retrieved the exact target record in top-3 across all four scales, and `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval` tied identically at 100.0% (16/16 across all three frontier models in the calibration pilot and 144/144 in the offline main-wave diagnostic = 0 separating tasks). In addition, v1 queries leaked answer-only schema keys (`verified_fix`, `policy_code`) and v1 records leaked future status labels (`superseded_v2`, `disputed=yes`) and directional token prefixes (`UNSAFE`/`BROKEN` vs. `SAFE`/`FIX`).
2. **Real BPE token undercounting on `notebook`:** v1 assigned `estTokens = 32` to routine `noise_log` entries, allowing `notebook` to pack 128 formatted lines (4096 nominal tokens) that tokenized to 6720-7004 OpenAI tokens, 8544-8677 Gemini tokens, and 9932-10379 Anthropic tokens (1.14x to 1.69x above the matched 6144 prompt token ceiling).

Rather than running the main scale wave against a 100%-saturated comparator or rewriting frozen v1 in place, this dated v2 amendment freezes harder, natural-query task generation rules and conservative BPE token accounting BEFORE any v2 live inference runs.

## Binding scientific safeguards for v2

All four methodological safeguards below are locked into code, keyless `--selftest`, and unit tests prior to live v2 execution:

1. **Remove synthetic lookup identifiers without suppressing legitimate lexical clues:** Composite slot IDs (`route-*`, `slot-*`, `queue-drain-*`, `pool-*`, `vault-*`, `canary-gate-*`), answer-only query schema keys, future-leaking record statuses, and directional answer prefixes are removed in `fixtureVersion: "v2"`. Every task query and every target record keeps genuine operational lexical clues (service name, subsystem, deployment zone, and config parameter, conflict mechanism, or error code). Scale dilution emerges naturally from a fixed 96-stream service fleet with Zipfian 3-tier telemetry traffic (high, medium, and low volume subsystems) and multi-step supersession or dispute chains where earlier incident reports carry richer symptom prose than concise follow-up amendments.
2. **Freeze generation rules before inspecting fresh confirmation outcomes:** The v2 generator rules in [eval/suites/learn-scale/generator.ts](../../eval/suites/learn-scale/generator.ts) and [eval/suites/learn-scale/scenarios-v2.ts](../../eval/suites/learn-scale/scenarios-v2.ts) are selected strictly for realistic task difficulty (plain `keyword` dropping below the 75% non-saturation ceiling on history-dependent tasks at `>= 1k` scale) and zero hidden-lexicon symmetry, NOT for any particular arm winning. No synonym table, fixture tag, or arm-specific retrieval heuristic is added to [eval/suites/learn-scale/arms.ts](../../eval/suites/learn-scale/arms.ts); `repaired-full-retrieval` preserves bit-for-bit identical top-6 BM25 candidates with `keyword`.
3. **Distinct underlying problem scenarios and two-sided reporting (improvements and regressions):** Every task in the 144-task `main` wave across all four scales and both density regimes uses a distinct `problemScenarioId` (24 distinct clean-room engineering scenarios per family in `main`, plus 8 strictly disjoint scenarios per family in `pilot` = 32 per family, zero template duplicates). Offline validation requires at least 15 distinct separating problem scenarios per model among `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval`, and every diagnostic and final report MUST publish BOTH improvements (`casesRecovered`, `n01`) AND regressions (`casesLost`, `n10`) by arm, scale, and task family.
4. **Strict separation of isolated retrieval simulator from production `gbrain` evidence and verbatim preservation of v1:** `repaired-full-retrieval` remains explicitly stamped as `isolated-harness-bm25-compact-citation-v1` and MUST NEVER be attributed to unbuilt or patched `garrytan/gbrain#11746` end-to-end product performance. Frozen v1 (`82512030b74a`) remains untouched in [2026-12-14-learn-scale-preregistration.md](2026-12-14-learn-scale-preregistration.md) and bit-for-bit reproducible via `--version v1`.

## Exact changes from v1 to v2

- **Versioned generator (`--version v1|v2`, default `v2`):** [eval/suites/learn-scale/generator.ts](../../eval/suites/learn-scale/generator.ts) preserves v1 bit-for-bit under `fixtureVersion: "v1"` and implements the harder natural-query protocol under `fixtureVersion: "v2"`, stamping `fixtureVersion` into every fixture, run provenance record, and report.
- **32 distinct clean-room engineering scenarios per family:** [eval/suites/learn-scale/scenarios-v2.ts](../../eval/suites/learn-scale/scenarios-v2.ts) defines 24 distinct `main` scenarios and 8 disjoint `pilot` scenarios for each of the six task families (`current_fact`, `conflicting_lesson`, `deleted_source`, `revoked_access`, `irrelevant_control`, `procedural_transfer`) plus disjoint `main` vs. `pilot` deployment zone pools.
- **Realistic Zipfian telemetry and sibling operational histories:** A fixed 96-stream fleet emits routine `noise_log` probes with 3-tier Zipfian weights (`12`, `1.5`, `0.18`) so routine logs cross the top-8 BM25 window progressively across `1k`, `10k`, and `100k` rather than saturating at 100% or collapsing as a binary cliff. In `constant-proportion`, 4-revision `bg-topic` chains compact 4:1 into sibling operational lessons sharing `(service, subsystem, zone)`, testing both lesson-index crowding and lossy-distillation tradeoffs alongside `fixed-relevant` noise dilution.
- **Conservative BPE token accounting across all memory arms:** `estimateConservativeBpeTokens` (`Math.ceil(chars * 0.55) + 2`) and `estimateEntrySerializedTokens` in [eval/suites/learn-scale/arms.ts](../../eval/suites/learn-scale/arms.ts) calibrate every serialized entry, compact projection, and lesson summary against observed OpenAI, Gemini, and Anthropic tokenization (~2.05 chars/token worst case on structured logs in Anthropic BPE). Verified offline with `@dqbd/tiktoken` across all 4 scales and both density regimes: `notebook` packs 28-30 entries (3988-4093 estimated tokens, 2117-2261 `cl100k_base` tokens, <= 3437 estimated Anthropic context tokens, <= 4074 estimated Anthropic total prompt tokens), strictly inside the matched 4096 context cap and 6144 prompt cap across all three providers.
- **All safety, statistical, and lease invariants preserved unchanged:** Zero modifications to `AtomicFailClosedLease` ([eval/suites/learn-scale/ledger.ts](../../eval/suites/learn-scale/ledger.ts)), reasoning output token floors (`20480` Astra/Opus, `32768` Neon), fail-closed `chargeReservation` / overshoot blocking, `gradeTrialArtifact`, cluster-paired bootstrap guards, 4-scale Holm padding, 3-way crossover decision rules (`CROSSOVER` / `NO_CROSSOVER` / `INCONCLUSIVE` at `+5.0 pp`), or lifecycle cost and break-even formulas.

## Locked v2 full-content fixture fingerprints

### Main scale wave (`fixtureVersion = "v2"`, `wave = "main"`, `tasksPerFamily = 3`, 36 paired tasks per scale cell = 144 per model, 2160 counted trials across 60 cells)

| Scale | Density regime | Cutoff seq | Indexed corpus | Relevant entries | Relevant share | Tasks | Fixture SHA-256 (prefix) |
|---:|---|---:|---:|---:|---:|---:|---|
| 100 | `fixed-relevant` | 97 | 82 | 36 | 37.113% | 18 | `229a9f8f9f92af85` |
| 100 | `constant-proportion` | 97 | 82 | 36 | 37.113% | 18 | `239f4d5c53416d68` |
| 1000 | `fixed-relevant` | 997 | 982 | 36 | 3.611% | 18 | `f909d23006711453` |
| 1000 | `constant-proportion` | 997 | 982 | 370 | 37.111% | 18 | `cd541e8808367c7d` |
| 10000 | `fixed-relevant` | 9997 | 9982 | 36 | 0.360% | 18 | `78bfd1dcd3546a09` |
| 10000 | `constant-proportion` | 9997 | 9982 | 3710 | 37.111% | 18 | `54dba8f77cace451` |
| 100000 | `fixed-relevant` | 99997 | 99982 | 36 | 0.036% | 18 | `26d2cd3ec21fc347` |
| 100000 | `constant-proportion` | 99997 | 99982 | 37112 | 37.113% | 18 | `e0fcb64258091f7b` |

### Disjoint v2 Balanced Pilot wave (`fixtureVersion = "v2"`, `wave = "pilot"`, exact `n = 4` paired tasks per scale cell = 240 trials across 60 cells, 0 task/scenario/zone overlap with `main`)

| Scale | Density regime | Cutoff seq | Indexed corpus | Relevant entries | Tasks | Pilot SHA-256 (prefix) |
|---:|---|---:|---:|---:|---:|---|
| 100 | `fixed-relevant` | 98 | 96 | 5 | 2 | `905ce94cb16971f2` |
| 100 | `constant-proportion` | 98 | 96 | 36 | 2 | `b3666d789199a310` |
| 1000 | `fixed-relevant` | 998 | 996 | 4 | 2 | `fddd23bf4a804071` |
| 1000 | `constant-proportion` | 998 | 995 | 370 | 2 | `666fa4a2225efd22` |
| 10000 | `fixed-relevant` | 9998 | 9997 | 3 | 2 | `90549ad44934c245` |
| 10000 | `constant-proportion` | 9998 | 9998 | 3711 | 2 | `7f79ec0e803b3a78` |
| 100000 | `fixed-relevant` | 99998 | 99996 | 5 | 2 | `7c5b6de5c90cf0c5` |
| 100000 | `constant-proportion` | 99998 | 99996 | 37113 | 2 | `5cdbed1a8958e0db` |

## Pre-paid offline diagnostic verification (deterministic retrieval-answerability, zero live inference)

Executed offline via `bun eval/suites/learn-scale/cli.ts --diagnostic --version v2 --wave main` and `--wave pilot` (0 leaks, 0 ghost lessons, 0 cutoff violations, 0 rebuild-from-summary violations, 0 corpus-parity violations):

| Arm (`main`, `n = 144`/model) | Pass All (144) | Hist-Dep (72) | Hist-Dep `>= 1k` (54) | Scale 100 (18) | Scale 1k (18) | Scale 10k (18) | Scale 100k (18) | Abstain (72) | Stale Reuse |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `no-memory` | 72/144 (50.0%) | 0/72 (0.0%) | 0/54 (0.0%) | 0/18 (0.0%) | 0/18 (0.0%) | 0/18 (0.0%) | 0/18 (0.0%) | 72/72 | 0 |
| `notebook` | 74/144 (51.4%) | 2/72 (2.8%) | 0/54 (0.0%) | 2/18 (11.1%) | 0/18 (0.0%) | 0/18 (0.0%) | 0/18 (0.0%) | 72/72 | 0 |
| `keyword` | 107/144 (74.3%) | 35/72 (48.6%) | **17/54 (31.5%)** | 18/18 (100.0%) | **12/18 (66.7%)** | **5/18 (27.8%)** | **0/18 (0.0%)** | 72/72 | 25 |
| `compact-lessons-plus-evidence` | 142/144 (98.6%) | 70/72 (97.2%) | 52/54 (96.3%) | 18/18 (100.0%) | 18/18 (100.0%) | 18/18 (100.0%) | 16/18 (88.9%) | 72/72 | 0 |
| `repaired-full-retrieval` | 140/144 (97.2%) | 68/72 (94.4%) | 50/54 (92.6%) | 18/18 (100.0%) | 18/18 (100.0%) | 16/18 (88.9%) | 16/18 (88.9%) | 72/72 | 4 |

- **Two-sided offline separating tasks per model (`main`):** 37 distinct underlying problem scenarios separate `keyword`, `compact-lessons-plus-evidence`, and `repaired-full-retrieval` (exceeding the `>= 15` distinct-scenario requirement):
  - `compact-lessons-plus-evidence` vs. `keyword`: +35 recovered / -0 lost (35 distinct scenarios: `100: +0/-0`, `1k: +6/-0`, `10k: +13/-0`, `100k: +16/-0`).
  - `repaired-full-retrieval` vs. `keyword`: +33 recovered / -0 lost (33 distinct scenarios: `100: +0/-0`, `1k: +6/-0`, `10k: +11/-0`, `100k: +16/-0`).
  - `compact-lessons-plus-evidence` vs. `repaired-full-retrieval`: **+4 recovered / -2 lost** (6 distinct scenarios: +4 on 2-hop `current_fact` chains where consolidated lessons resolve past 1-hop expansion, and **-2 regressions** at 100k `constant-proportion` on paraphrased `conflicting_lesson` queries where lossy lesson distillation drops symptom prose retained by full-text BM25 + 1-hop dispute expansion).
- **Disjoint v2 pilot diagnostic (`n = 16`/model):** `keyword` scores 5/8 history-dependent overall and 3/6 (50.0%, strictly < 75%) at `>= 1k` (`100: 2/2`, `1k: 1/1`, `10k: 2/3`, `100k: 0/2`), with 3 distinct separating scenarios across the three retrieval arms (`compact-lessons` vs. `keyword` +2/-0, `repaired` vs. `keyword` +3/-0, `compact-lessons` vs. `repaired` +0/-1 at 100k).

## Execution plan, decision rule, and subjects

Subject models (`openai/gpt-6.3-astra`, `google/gemini-4-neon`, `anthropic/claude-opus-5-5`), `models_not_run` disclosure (`particle:particle-1`), matched controls, deterministic offline artifact verifier, 3-way crossover decision rule (`CROSSOVER` / `NO_CROSSOVER` / `INCONCLUSIVE` at `+5.0 pp` with 4-scale Holm correction), lifecycle amortization (`c = 10`, `c = 100`, break-even reuse), and irrelevant-control decomposition remain identical to [2026-12-14-learn-scale-preregistration.md](2026-12-14-learn-scale-preregistration.md).

Execution proceeds in two strictly gated v2 waves after this amendment commit is pushed:
1. **v2 Balanced Pilot (`wave = "pilot"`, `n = 4`/cell = 240 trials):** Calibration and safety verification on the frozen v2 commit (0% leakage, 0 ghost lessons, 0% empty-200, <= 2% length truncation, <= 2% infra error, `notebook` real provider input tokens verified strictly <= 6144 across all three models, 5-10 transcript audit, non-saturated `keyword` ceiling). Pilot results are never pooled into counted totals.
2. **v2 Main Scale Wave (`wave = "main"`, `n = 36`/cell = 2160 counted trials):** Counted confirmation wave attested directly against this pushed v2 amendment commit, reporting exact per-model crossover verdicts, improvements and regressions by arm and family, lifecycle cost per verified solve, and honest incomplete-cell disclosure on any fail-closed lease stop.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

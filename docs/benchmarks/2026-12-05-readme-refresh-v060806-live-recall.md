# Live recall phase 2 on stable gbrain v0.60.806.0 (Row 1 results)

Measured 2026-12-05 to 2026-12-06 UTC. Tracking issues: `GST-5244` (under `GST-4916`). Preregistration: [2026-12-05-readme-refresh-v060806-preregistration.md](2026-12-05-readme-refresh-v060806-preregistration.md) (registry entry `readme-refresh-v060806-live-recall` in [preregistrations.d/readme-refresh-v060806.json](preregistrations.d/readme-refresh-v060806.json), including Amendments 1 and 2).
Measured on promoted `stable` gbrain **`v0.60.806.0`** (`stable-v0.60.806.0`, commit `754180980e9f52ea57515e923d8985d6f5aa9bf4`, loaded as a verified overlay on Postgres schema `v348`, runner commit `2b6ea4e84623e41b311e298aa99ae241fb09c70d`).
Public redacted artifacts: frontier [scorecard.json](2026-12-05-readme-refresh-v060806-live-recall/stage2a-frontier/scorecard.json) · [scorecard.md](2026-12-05-readme-refresh-v060806-live-recall/stage2a-frontier/scorecard.md) · `particle-1` [scorecard.json](2026-12-05-readme-refresh-v060806-live-recall/stage2b-particle/scorecard.json) · [scorecard.md](2026-12-05-readme-refresh-v060806-live-recall/stage2b-particle/scorecard.md) · blind judge panels [panel-astra-summary.json](2026-12-05-readme-refresh-v060806-live-recall/panel-astra-summary.json) · [panel-neon-summary.json](2026-12-05-readme-refresh-v060806-live-recall/panel-neon-summary.json).

**Settled call:** Refresh Row 1 of `garrytan/gbrain` `README.md` and `docs/proof.md` with the same-day `v0.60.806.0` Live Recall Phase 2 results across all four tested models (`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon`) and their answer cost per correct answer: all four models beat no-retrieval by **+54.1 to +72.5 percentage points** (`p = 0`, 0 tasks worse), both primary models beat same-day `grep`+`read` on plain and grounded correctness at lower cost per correct answer (`claude-opus-5-5` **86.7% vs 77.3%**, `+9.3 pp`, `p = 0.0352`; grounded **76.5% vs 63.9%**, `+12.4 pp`, `p = 0.0118`; `particle-1` **64.3% vs 48.0%**, `+16.3 pp`, `p = 0.0131`; grounded **49.0% vs 34.7%**, `+14.3 pp`, `p = 0.0331`), while `gemini-4-neon` (**80.6% vs 75.5%**, `+5.1 pp`, `p = 0.2668`) and `gpt-6.2-sol` (**67.3% vs 74.5%**, `-7.1 pp`, `p = 0.1447`) show no measurable difference from `grep`+`read` and are reported plainly beside the dropped `v0.60.613.0` drift anchor (`LR_SCHEMA_MISMATCH` on schema `v348`) and shipped fail-open keyword timeout counts; both cross-family judges pass the R138 blind three-family model-panel check (checked by a model panel, not people).

## Takeaways

- **We learned that `gbrain v0.60.806.0`'s interactive read tools beat no-retrieval by +54.1 to +72.5 points across all four models (0 tasks worse on any model, `p = 0`), and beat same-day `grep`+`read` over exported Markdown pages on both primary models while costing 33% to 36% less per correct answer. You should give your agent `gbrain`'s `query`, `search`, and `get_page` tools directly on personal notes instead of raw file `grep`, especially for `claude-opus-5-5` and low-cost models like `particle-1`.** On the 98 kept paraphrased tasks, `claude-opus-5-5` reaches **86.7%** correct (**76.5%** correct and grounded, **$0.1296** per correct answer) against **14.3%** with no retrieval (**+72.5 pp**, 95% cluster CI `+63.9` to `+80.4`, Holm `p = 0`) and **77.3%** with `grep`+`read` (**+9.3 pp**, `+2.1` to `+16.9`, `p = 0.0352` on `n = 97` paired tasks; grounded **+12.4 pp**, `+4.2` to `+20.9`, `p = 0.0118`; `$0.1296` vs `$0.1939`/correct). `particle-1` reaches **64.3%** (**49.0%** grounded, **$0.0226**/correct) against **10.2%** with no retrieval (**+54.1 pp**, `+44.2` to `+64.2`, Holm `p = 0`) and **48.0%** with `grep`+`read` (**+16.3 pp**, `+5.0` to `+28.0`, `p = 0.0131`; grounded **+14.3 pp**, `+2.8` to `+26.0`, `p = 0.0331`; `$0.0226` vs `$0.0351`/correct).
- **We learned that `gbrain v0.60.806.0` did not measurably separate from `grep`+`read` on `gemini-4-neon` or `gpt-6.2-sol`, and `gpt-6.2-sol` trailed `grep`+`read` on the point estimate despite seeing the gold page in 89.8% of `gbrain` runs. You should test tool-use behavior per model rather than assuming every frontier model gains equally over file `grep`.** `gemini-4-neon` scored **80.6%** vs **75.5%** (**+5.1 pp**, 95% CI `-2.0` to `+12.2`, `p = 0.2668`; grounded **68.4%** vs **67.3%**, `+1.0 pp`, `p = 1`, no measurable difference) at lower answer cost (**$0.1783** vs **$0.2506**/correct). `gpt-6.2-sol` scored **67.3%** vs **74.5%** (**-7.1 pp**, 95% CI `-15.0` to `+1.0`, `p = 0.1447`; grounded **61.2%** vs **65.3%**, `-4.1 pp`, `p = 0.5069`, no measurable difference, including **1 `model_error`** kept in Arm B's 98-task denominator) at **$0.0681** vs **$0.0559**/correct. On `gbrain`, `gpt-6.2-sol` saw the gold page on **89.8%** of tasks, opened it on only **44.9%**, abstained on **0.0%**, and answered confidently wrong on **27.6%** (27 of 98 tasks).
- **We learned that `particle-1` cuts answer cost per correct answer 5.7x below `claude-opus-5-5` ($0.0226 vs $0.1296) while trading 22.4 points of accuracy (64.3% vs 86.7%), and that shipped keyword-search timeouts still fire on this live database. You should choose `claude-opus-5-5` when recall and grounded citations matter most, choose `particle-1` when unit cost dominates, and treat these numbers with the scope limits below.** Two structural boundaries qualify this refresh: (1) the conditional `v0.60.613.0` drift anchor was dropped before any paid call under the preregistered `LR_SCHEMA_MISMATCH` rule because `v0.60.613.0` (schema 296) cannot read Postgres schema `v348`, and (2) per Amendment 2 (`--count-keyword-timeouts`), shipped fail-open keyword search timeouts (**165** calls across **124** episodes in Stage 2a; **117** calls across **68** episodes in Stage 2b) were counted in the denominators as shipped behavior rather than excluded as `degraded`. Every judged accuracy figure was graded cross-family and **checked by a model panel, not people**.

## Table 1: Primary pair (`claude-opus-5-5` and `particle-1`) and all four tested models

All four readers answered the same **98 kept paraphrased tasks** (of 99 frozen, 86 gold clusters) on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`, schema `v348`) with three same-day arms: Arm A (`no-retrieval`), Arm B (`gbrain v0.60.806.0` read tools: `query`, `search`, `get_page`), and Arm `grep` (`grep`+`read`+`list_files` over a confined read-only export of remote-accessible `default`-source Markdown pages). Primary models lead the table, followed by `gpt-6.2-sol` and `gemini-4-neon`. Confidence intervals resample gold clusters. All judged figures were **checked by a model panel, not people**.

| Model | Arm | Judge | Counted (excluded) | Correct % (95% CI) | Correct & grounded % (95% CI) | Answer cost / correct |
|---|---|---|---:|---:|---:|---:|
| **`claude-opus-5-5`** | **B (`gbrain v0.60.806.0`)** | `gpt-6.2-astra` | 98 (0) | **86.7%** (80.2–92.8), 85/98 | **76.5%** (68.6–84.2), 75/98 | **$0.1296** |
| `claude-opus-5-5` | `grep` (`grep+read`) | `gpt-6.2-astra` | 97 (1 `judge_error`) | 77.3% (69.4–85.0), 75/97 | 63.9% (54.5–73.4), 62/97 | $0.1939 |
| `claude-opus-5-5` | A (`no-retrieval`) | `gpt-6.2-astra` | 98 (0) | 14.3% (7.8–21.6), 14/98 | n/a | $0.0608 |
| **`particle-1`** | **B (`gbrain v0.60.806.0`)** | `gpt-6.2-astra` | 98 (0) | **64.3%** (54.5–74.3), 63/98 | **49.0%** (38.8–59.1), 48/98 | **$0.0226** |
| `particle-1` | `grep` (`grep+read`) | `gpt-6.2-astra` | 98 (0) | 48.0% (38.7–57.3), 47/98 | 34.7% (25.3–44.3), 34/98 | $0.0351 |
| `particle-1` | A (`no-retrieval`) | `gpt-6.2-astra` | 98 (0) | 10.2% (4.9–16.7), 10/98 | n/a | $0.0073 |
| `gpt-6.2-sol` | B (`gbrain v0.60.806.0`) | `gemini-4-neon` | 98 (0; 1 `model_error` counted) | 67.3% (57.9–76.6), 66/98 | 61.2% (51.6–71.0), 60/98 | $0.0681 |
| `gpt-6.2-sol` | `grep` (`grep+read`) | `gemini-4-neon` | 98 (0) | 74.5% (65.7–82.8), 73/98 | 65.3% (56.6–74.5), 64/98 | $0.0559 |
| `gpt-6.2-sol` | A (`no-retrieval`) | `gemini-4-neon` | 98 (0) | 10.2% (4.8–16.5), 10/98 | n/a | $0.0208 |
| `gemini-4-neon` | B (`gbrain v0.60.806.0`) | `gpt-6.2-astra` | 98 (0) | 80.6% (72.3–88.4), 79/98 | 68.4% (59.8–76.8), 67/98 | $0.1783 |
| `gemini-4-neon` | `grep` (`grep+read`) | `gpt-6.2-astra` | 98 (0) | 75.5% (67.0–83.7), 74/98 | 67.3% (57.8–76.8), 66/98 | $0.2506 |
| `gemini-4-neon` | A (`no-retrieval`) | `gpt-6.2-astra` | 98 (0) | 8.2% (3.1–14.1), 8/98 | n/a | $0.1128 |

- **`particle-1` gap to frontier `claude-opus-5-5`:** On `gbrain v0.60.806.0` (Arm B), `particle-1` scores **64.3%** (95% cluster CI `54.5%–74.3%`) against `claude-opus-5-5`'s **86.7%** (`80.2%–92.8%`), **22.4 percentage points lower** (and **49.0%** vs **76.5%** on correct and grounded, **27.6 points lower**), while cutting answer cost per correct answer **5.7x** (**$0.0226** vs **$0.1296**). On `grep`+`read`, `particle-1` scores **48.0%** (`38.7%–57.3%`) against Opus's **77.3%** (`69.4%–85.0%`), **29.4 points lower**, at **$0.0351** vs **$0.1939** per correct answer (**5.5x** cheaper). Because frontier models ran in Stage 2a and isolated `particle-1` ran in Stage 2b, the cross-model comparison cites each cell's marginal gold-cluster 95% CI from the two redacted scorecards.
- **All 12 cells valid:** Every cell passed with `invalid: false`, **0** `harness_error`, **0** `timed_out`, **0** `degraded`, **0** `unjudged`, and **0** AI safety-filter refusals (`ai_refusals: {}`). On `claude-opus-5-5` `grep`, **1** task returned a persistent `judge_error` even on re-judge retry and was excluded per the runner contract, leaving `n = 97` counted pairs for Opus B vs `grep`. On `gpt-6.2-sol` Arm B, **1** `model_error` stayed in the 98-task denominator as a product failure.

## Table 2: Paired comparisons (gold-cluster 95% CI and exact cluster `p`)

Intervals and two-sided exact `p`-values treat each of the **86 gold clusters** as one unit (11 clusters hold multiple tasks sharing a gold page: one cluster of size 3 and ten of size 2). Primary P1 tests (`B` vs `A` for `claude-opus-5-5` and `particle-1`) carry Holm-Bonferroni adjustment; Arm `B` vs `grep` and the other two models' contrasts are reported from the scorecards' descriptive comparisons with unadjusted exact cluster `p` and McNemar `p`.

| Model | Comparison | Metric | Pairs | Arm 1 | Arm 2 | Delta (Arm 2 − Arm 1, 95% CI) | Wins / losses (tasks worse) | Cluster `p` (McNemar `p`) | Observed MDE | Reading |
|---|---|---|---:|---:|---:|---|---:|---:|---:|---|
| **`claude-opus-5-5`** | **B vs A (primary P1)** | Correct | 98 | 14.3% | 86.7% | **+72.5 pp** (+63.9 to +80.4) | 71 / 0 (0) | **`0`** (Holm `0`) | 11.9 pp | **B above A** |
| **`claude-opus-5-5`** | **B vs `grep`** | Correct | 97 | 77.3% | 86.6%* | **+9.3 pp** (+2.1 to +16.9) | 13 / 4 (4) | **`0.0352`** (`0.0490`) | 10.8 pp | **B above grep** |
| **`claude-opus-5-5`** | **B vs `grep`** | Grounded | 97 | 63.9% | 76.3%* | **+12.4 pp** (+4.2 to +20.9) | 18 / 6 (6) | **`0.0118`** (`0.0227`) | 12.2 pp | **B above grep** |
| `claude-opus-5-5` | `grep` vs A | Correct | 97 | 14.4% | 77.3% | +62.9 pp (+53.0 to +72.2) | 62 / 1 (1) | `0` (`0`) | 13.8 pp | grep above A |
| **`particle-1`** | **B vs A (primary P1)** | Correct | 98 | 10.2% | 64.3% | **+54.1 pp** (+44.2 to +64.2) | 53 / 0 (0) | **`0`** (Holm `0`) | 14.4 pp | **B above A** |
| **`particle-1`** | **B vs `grep`** | Correct | 98 | 48.0% | 64.3% | **+16.3 pp** (+5.0 to +28.0) | 26 / 10 (10) | **`0.0131`** (`0.0113`) | 17.1 pp | **B above grep** |
| **`particle-1`** | **B vs `grep`** | Grounded | 98 | 34.7% | 49.0% | **+14.3 pp** (+2.8 to +26.0) | 24 / 10 (10) | **`0.0331`** (`0.0243`) | 17.0 pp | **B above grep** |
| `particle-1` | `grep` vs A | Correct | 98 | 10.2% | 48.0% | +37.8 pp (+28.0 to +47.5) | 39 / 2 (2) | `0` (`0`) | 14.3 pp | grep above A |
| `gpt-6.2-sol` | B vs A | Correct | 98 | 10.2% | 67.3% | **+57.1 pp** (+47.5 to +66.7) | 56 / 0 (0) | **`0`** (`0`) | 13.5 pp | **B above A** |
| `gpt-6.2-sol` | B vs `grep` | Correct | 98 | 74.5% | 67.3% | -7.1 pp (-15.0 to +1.0) | 4 / 11 (11) | `0.1447` (`0.1185`) | 11.6 pp | no measurable difference |
| `gpt-6.2-sol` | B vs `grep` | Grounded | 98 | 65.3% | 61.2% | -4.1 pp (-13.0 to +5.0) | 8 / 12 (12) | `0.5069` (`0.5034`) | 12.9 pp | no measurable difference |
| `gpt-6.2-sol` | `grep` vs A | Correct | 98 | 10.2% | 74.5% | +64.3 pp (+54.8 to +73.5) | 63 / 0 (0) | `0` (`0`) | 13.5 pp | grep above A |
| `gemini-4-neon` | B vs A | Correct | 98 | 8.2% | 80.6% | **+72.5 pp** (+63.2 to +81.2) | 71 / 0 (0) | **`0`** (`0`) | 12.9 pp | **B above A** |
| `gemini-4-neon` | B vs `grep` | Correct | 98 | 75.5% | 80.6% | +5.1 pp (-2.0 to +12.2) | 10 / 5 (5) | `0.2668` (`0.3018`) | 10.1 pp | no measurable difference |
| `gemini-4-neon` | B vs `grep` | Grounded | 98 | 67.3% | 68.4% | +1.0 pp (-6.2 to +8.2) | 9 / 8 (8) | `1` (`1`) | 10.4 pp | no measurable difference |
| `gemini-4-neon` | `grep` vs A | Correct | 98 | 8.2% | 75.5% | +67.3 pp (+57.7 to +76.3) | 67 / 1 (1) | `0` (`0`) | 13.4 pp | grep above A |

**On `claude-opus-5-5`, the single excluded `judge_error` task on `grep` scored correct and grounded on Arm B, so the 97-task paired Arm B means are 86.6% (84/97) and 76.3% (74/97), compared with 86.7% (85/98) and 76.5% (75/98) across all 98 tasks.*

## Table 3: Per-cell diagnostics — why models separated on `gbrain` vs `grep`+`read`

| Model | Arm | Partial % | Abstained % | No answer % | Confidently wrong % | Contradicted % | Gold seen / opened / cited % | Mean turns / tool calls | Latency p50 / p95 (s) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `claude-opus-5-5` | A | 13.3 | 81.6 | 0.0 | 4.1 | 3.1 | n/a / n/a / n/a | 1.00 / 0.00 | 4.1 / 9.6 |
| `claude-opus-5-5` | B | 11.2 | 2.0 | 1.0 | 10.2 | 3.1 | 87.8 / 22.4 / 80.6 | 3.94 / 3.29 | 23.9 / 86.5 |
| `claude-opus-5-5` | `grep` | 11.3 | 0.0 | 9.3 | 13.4 | 5.2 | n/a / n/a / 75.5 | 6.98 / 7.59 | 26.7 / 47.5 |
| `particle-1` | A | 7.1 | 87.8 | 0.0 | 2.0 | 2.0 | n/a / n/a / n/a | 1.01 / 0.00 | 1.0 / 7.7 |
| `particle-1` | B | 14.3 | 0.0 | 19.4 | 16.3 | 2.0 | 86.7 / 68.4 / 65.3 | 6.56 / 10.26 | 34.9 / 98.8 |
| `particle-1` | `grep` | 5.1 | 0.0 | 45.9 | 6.1 | 1.0 | n/a / n/a / 49.0 | 9.42 / 15.74 | 24.4 / 51.3 |
| `gpt-6.2-sol` | A | 10.2 | 79.6 | 0.0 | 10.2 | 2.0 | n/a / n/a / n/a | 1.02 / 0.00 | 2.4 / 8.2 |
| `gpt-6.2-sol` | B | 23.5 | 0.0 | 5.1 | **27.6** | 2.0 | **89.8** / 44.9 / 66.3 | 4.08 / 5.33 | 20.9 / 77.3 |
| `gpt-6.2-sol` | `grep` | 22.4 | 0.0 | 0.0 | 25.5 | 1.0 | n/a / n/a / 69.4 | 5.13 / 7.23 | 16.5 / 59.8 |
| `gemini-4-neon` | A | 15.3 | 87.8 | 0.0 | 4.1 | 2.0 | n/a / n/a / n/a | 1.00 / 0.00 | 5.4 / 12.4 |
| `gemini-4-neon` | B | 14.3 | 0.0 | 4.1 | 15.3 | 1.0 | 93.9 / 83.7 / 81.6 | 4.58 / 8.66 | 47.2 / 145.7 |
| `gemini-4-neon` | `grep` | 9.2 | 0.0 | 14.3 | 10.2 | 1.0 | n/a / n/a / 71.4 | 7.67 / 15.33 | 49.7 / 95.5 |

Three behavioral patterns stand out directly from the scorecards:

1. **Why `claude-opus-5-5` and `particle-1` beat `grep`+`read` at lower cost:** On `gbrain`, Opus finished in roughly half the turns and tool calls of `grep` (3.94 turns / 3.29 calls vs 6.98 turns / 7.59 calls), hit `no_answer` on only 1.0% vs 9.3%, and cited supported pages 91.7% vs 82.9% of the time. On `grep`, `particle-1` ran out of turns without answering on **45.9%** of tasks (45 of 98, averaging 9.42 turns and 15.74 tool calls), compared with **19.4%** `no_answer` (6.56 turns / 10.26 calls) on `gbrain`.
2. **Why `gpt-6.2-sol` did not beat `grep`+`read` despite high retrieval exposure:** `gbrain` put the gold page into `gpt-6.2-sol`'s search results on **89.8%** of tasks (higher than Opus's 87.8% and `particle-1`'s 86.7%), yet Sol opened the gold page on only **44.9%** of tasks, cited it on **66.3%**, never abstained (**0.0%**), and submitted a **confidently wrong** answer on **27.6%** (27 of 98) and a partial answer on **23.5%** (23 of 98), alongside 1 `model_error` counted in the Arm B denominator. On `grep`, Sol had **0.0%** `no_answer` and slightly higher gold citation (69.4%), leaving the paired difference at `-7.1 pp` (`-15.0` to `+1.0`, `p = 0.1447`, no measurable difference).
3. **Why `gemini-4-neon` narrowed the gap:** `gemini-4-neon` had the highest gold exposure on `gbrain` (**93.9%** seen, **83.7%** opened, **81.6%** cited), beating `grep` on `no_answer` (4.1% vs 14.3%) and tool calls (8.66 vs 15.33) and cutting answer cost per correct answer by 29% (**$0.1783** vs **$0.2506**), but gave more confidently wrong answers on Arm B (15.3% vs 10.2%), leaving the accuracy difference at `+5.1 pp` (`-2.0` to `+12.2`, `p = 0.2668`, no measurable difference).

### Original vs replacement tasks (descriptive)

Across the 98 kept tasks, **36** come from the first task freeze (12 `identifier`, 19 `error_string`, 2 `time_window`, 0 `cross_source`, 3 `topic`) and **62** are replacement tasks added after the first freeze (6 `identifier`, 1 `error_string`, 18 `time_window`, 20 `cross_source`, 17 `topic`). Unadjusted B vs A gains hold across both subsets:

- `claude-opus-5-5`: original **+75.0 pp** (11.1% → 86.1%, 95% CI `+60.0` to `+88.6`, `n = 36`); replacement **+71.0 pp** (16.1% → 87.1%, `+60.6` to `+81.0`, `n = 62`).
- `particle-1`: original **+66.7 pp** (5.6% → 72.2%, `+50.0` to `+82.3`, `n = 36`); replacement **+46.8 pp** (12.9% → 59.7%, `+34.3` to `+59.3`, `n = 62`).

## Blind three-family judge panel checks (checked by a model panel, not people)

Both cross-family judges were checked on **120 stratified blind items** drawn across arms (seed `4259`, zero truncated judge verdicts across all 1,080 counted judge calls: `gpt-6.2-astra` 561 rows in Stage 2a + 230 rows in Stage 2b, `gemini-4-neon` 289 rows in Stage 2a). Panel voters never included the judge's provider family, weighted 1.0 vote per independent provider family (splitting Google 0.5/0.5 between `gemini-4-neon` and `gemini-4-carbon`), with strict family majority and ties counted as `cant_tell`. Passing required `>= 100` decided items, Cohen's `kappa >= 0.6`, `<= 1%` voter failure, and `<= 15%` `cant_tell` drop rate. All judge checks were **checked by a model panel, not people**.

| Judge checked | Models graded | Blind voters (weight per family) | Decided / N (`cant_tell` drop) | Failed votes | Agreement (`po`) & Cohen's `kappa` (95% CI) | Per-arm judge error (A / B / `grep`) | Status |
|---|---|---|---:|---:|---|---|---|
| `openai:gpt-6.2-astra` ([summary](2026-12-05-readme-refresh-v060806-live-recall/panel-astra-summary.json)) | `claude-opus-5-5`, `particle-1`, `gemini-4-neon` | `gemini-4-neon` (0.5) + `gemini-4-carbon` (0.5), `claude-opus-5-5` (1.0), `xai:grok-4.7` (1.0) | **114 / 120** (**5.0%**) | **0** | `po = 0.9825`, **`kappa = 0.9633`** (`0.9129–1.0137`; 68 CC, 2 FN, 0 FP, 44 NC) | A **2.44%** (`n=41`) / B **2.63%** (`n=38`) / `grep` **0.00%** (`n=35`) | **PASS** |
| `openai:gpt-6.2-astra` (Google-excluded sensitivity on `gemini-4-neon` items) | `gemini-4-neon` slice (`n = 40`) | `claude-opus-5-5` (1.0), `xai:grok-4.7` (1.0) only (zero OpenAI, zero Google) | **34 / 40** (**15.0%**) | **0** | `po = 1.0000`, **`kappa = 1.0000`** (34/34 exact match: 19 CC, 0 FN, 0 FP, 15 NC) | 0 disagreements on decided items | **PASS (sensitivity)** |
| `gemini:gemini-4-neon` ([summary](2026-12-05-readme-refresh-v060806-live-recall/panel-neon-summary.json)) | `gpt-6.2-sol` | `gpt-6.2-astra` (1.0), `claude-opus-5-5` (1.0), `xai:grok-4.7` (1.0) | **120 / 120** (**0.0%**) | **0** | `po = 0.9167`, **`kappa = 0.8303`** (`0.7296–0.9310`; 63 CC, 5 FN, 5 FP, 47 NC) | A **0.00%** (`n=36`) / B **10.00%** (`n=40`) / `grep` **13.64%** (`n=44`) | **PASS** |

- **Per-answering-model breakdown for `openai:gpt-6.2-astra`:** `claude-opus-5-5` `kappa = 1.0000` (`n = 39`, 28/28 and 11/11), `particle-1` `kappa = 1.0000` (`n = 37`, 20/20 and 17/17), and `gemini-4-neon` `kappa = 0.8939` (`n = 38`, 95% CI `0.7507–1.0370`, 2 FN / 0 FP). Because `panel-astra-summary.json` seated Google voters alongside Anthropic and xAI on the shared 120-item draw, the host also computed the **Google-excluded sensitivity** on the 40 `gemini-4-neon` items using only `claude-opus-5-5` and `xai:grok-4.7`: both voters returned non-`cant_tell` labels on 39/40 items and agreed on 34/40 (15.0% `cant_tell` drop, at the 15% cap), matching `gpt-6.2-astra` on **34 of 34** decided items (**`kappa = 1.0000`**).
- **Per-arm error note for `gemini:gemini-4-neon` (grading `gpt-6.2-sol`):** Judge 2 passed overall (`kappa = 0.8303`, 120/120 decided, 0% drop) with symmetric total errors (5 FP, 5 FN), but its per-arm errors leaned slightly against Arm B (1 FP / 3 FN, error 10.0%, `kappa = 0.7500`) and slightly in favor of `grep` (4 FP / 2 FN, error 13.64%, `kappa = 0.5433`). That arm-level noise sits well inside the wide non-significant confidence interval for Sol B vs `grep` (`-15.0` to `+1.0 pp`).

## Dropped drift anchor, shipped timeouts, and scope limits

- **`v0.60.613.0` drift anchor dropped pre-paid (`LR_SCHEMA_MISMATCH`):** Before any paid run, the keyless read-only smoke check of `gbrain v0.60.613.0` (`98dda48fb9fd`, schema 296) against Postgres schema `v348` exited `3` (`LR_SCHEMA_MISMATCH`). Per the preregistration, the drift-anchor arm was dropped before any paid call. Earlier November 9 `v0.60.613.0` results ([2026-11-09-live-recall-phase2.md](2026-11-09-live-recall-phase2.md)) and the December 1 cross-date `grep`+`read` baseline ([2026-12-01-live-recall-grep-baseline.md](2026-12-01-live-recall-grep-baseline.md)) remain cross-date historical context; all comparisons in this report are same-day paired on schema `v348`.
- **98 of 99 frozen tasks kept:** From 100 submitted tasks, 1 was dropped at the original freeze as unreachable to a remote caller (99 frozen, `tasks.jsonl` sha256 prefix `0b849b89178b`), and 1 additional gold page became unreachable to a remote caller before the run (`gold_missing_at_run: 1`), leaving 98 kept tasks across 86 gold clusters (18 `identifier`, 20 `error_string`, 20 `time_window`, 20 `cross_source`, 20 `topic`). On `claude-opus-5-5` `grep`, 1 persistent `judge_error` leaves `n = 97`.
- **Shipped fail-open keyword search timeouts counted in denominators:** Under Amendment 2 (`--count-keyword-timeouts`), episodes where `gbrain v0.60.806.0` failed open on a keyword statement timeout stayed in the cell denominators as shipped behavior instead of being excluded as `degraded`. Recorded `custody.degraded_stages` counts:
  - Stage 2a (frontier): `keyword_arm_timeout: 165` across `124` episodes (`keyword_candidates_incomplete: 233`, `vector_candidates_incomplete: 43`, `keyword_relaxed_carried: 31`, `keyword_count_unavailable: 14`, `safe_index_pending: 1040`, `projection_pending: 1040`).
  - Stage 2b (`particle-1`): `keyword_arm_timeout: 117` across `68` episodes (`keyword_candidates_incomplete: 127`, `vector_candidates_incomplete: 13`, `keyword_relaxed_carried: 12`, `keyword_count_unavailable: 1`, `safe_index_pending: 682`, `projection_pending: 682`).
- **One brain, remote posture, one trial per task:** This measures one live personal brain under `privacy_posture: remote`, `remote_private_pages: false`, and `source_scope_default: true` (what a remote agent may open, not local private pages), with one trial per task. All gold answers and item-level transcripts remain strictly private on the host and never enter this repository.

## Method notes and custody provenance

- **Build & search settings:** `gbrain v0.60.806.0` (`754180980e9f52ea57515e923d8985d6f5aa9bf4`) loaded as a verified overlay (`gbrain_overlay: true`), Postgres schema `348`, `search_mode: tokenmax`, `embedding_model: voyage:voyage-4`, `reranker_model: voyage:rerank-2.5`, `crag_escalation: false`, `crag_think: false`, `result_cache: false`. Loop settings: `effort: medium`, `max_output_tokens: 8192`, `max_turns: 12`, `tool_result_chars: 16000`, `concurrency: 4`, `openai_store: false`.
- **Read-only custody and redaction:** Both runs verified `readonly_verified_start: true`, `readonly_verified_end: true`, `barrier: no_write_privilege`, `connection: transaction_pooler_rewritten`, `ai_refusals: {}`, and `export_deleted: true` (the temporary read-only `grep` Markdown export was deleted on exit). Every public scorecard passed `eval/runner/live-recall/redact-scorecard.ts` (removing run caps, cost totals, and cell spend while keeping answer cost per correct answer) and `validateTaskScorecard`.
- **Keyless verification in this repository:** `bun test test/eval/live-recall-r54-r138.test.ts` verifies the runner's R54 model routing, R138 panel checks, and `--count-keyword-timeouts` accounting offline without provider keys.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Changelog

### 2026-12-05: Initial Row 1 Live Recall Phase 2 refresh results on gbrain v0.60.806.0

Published the redacted Stage 2a frontier and Stage 2b `particle-1` Live Recall Phase 2 scorecards and both R138 blind model-panel summaries (`openai:gpt-6.2-astra` `kappa = 0.9633` with Google-excluded `gemini-4-neon` sensitivity `kappa = 1.0000`; `gemini:gemini-4-neon` `kappa = 0.8303`; checked by a model panel, not people) on promoted `stable` `gbrain v0.60.806.0` (`754180980e9f`, 98 kept of 99 frozen tasks, `v0.60.613.0` drift anchor dropped on `LR_SCHEMA_MISMATCH`, shipped fail-open keyword timeouts counted per Amendment 2).

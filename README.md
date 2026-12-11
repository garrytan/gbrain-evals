# gbrain-evals

Public benchmark suite measuring whether AI agents answer more questions correctly with
[gbrain](https://github.com/garrytan/gbrain) than without it. Public datasets, comparison adapters, scoring
runners, and published scorecards live here so you can inspect receipts, rerun public suites, or test another
memory system on the same tasks; private Live Recall tasks stay out of Git with redacted scorecards committed
([Quick start](#quick-start) · [Current results](#current-results) · [Known limits](#known-limits)).

## What gbrain does

gbrain stores notes, conversations, and documents as plain Markdown files, indexes them in Postgres or embedded
PGLite, and gives agents CLI and MCP tools (`query`, `search`, `get_page`, `recall`, `forget`) to save, search,
update, and remove knowledge. It combines keyword search, vector search, optional reranking, typed page
relationships, source trust labels, and role-scoped access control. This repository installs gbrain's newest
release ([the pin](docs/gbrain-under-test.md#the-pin)). Rows below name the exact build each run measured
(earlier than the current pin until re-measured).

## Current results

- **We learned** interactive gbrain read tools beat same-day `grep`+`read` on personal notes for both primary
  models and prove non-inferior to a 40-turn file agent on 10M-token logs at 2.81x lower query cost per correct
  answer (excl. `$8.71`/conv build), while gbrain's top-5 retrieval beats plain Postgres hybrid search on
  LongMemEval-S across all four models. **You should** wire gbrain's interactive tools into your agent loop for
  large corpora and use gbrain's retrieval stack instead of hand-rolling Postgres hybrid search.
- **We learned** memory-layer role permissions eliminate restricted canary exposures (0/120 vs 120/120 on plain
  Postgres and files), gbrain's trust-labelled configuration cuts planted false-claim adoption 3.2x vs plain
  Postgres (no labels-only ablation on this build), and `v0.60.793.0` removes unrelated-edit false flags on
  standing questions while holding automatic dedupe at 100.0% precision. **You should** enforce access boundaries
  in the memory layer instead of system prompts, especially on low-cost models like `particle-1`, and evaluate
  the full trust-labelled configuration rather than labels alone.
- **We learned** on `v0.60.835.0` (Step A + production `balanced` 12k budget, `gbrain_12k`), single-shot
  gbrain closes the LoCoMo10 multi-hop accuracy deficit vs whole-conversation paste (81.3% vs 78.1% pooled;
  0.0 pp gap on Opus 87.5% and Neon 84.4%; +12.5 pp vs same-build `gbrain_5k`, clustered sign-flip `p = 0.125`,
  McNemar `p = 0.0118`; +15.6 pp combined build+budget vs `v0.60.829.0` 5k on every model, alongside a -2.5 pp
  cross-run paste control shift driven by `particle-1` -8.5 pp) and sits at 83.5% vs 83.0% paste pooled (+0.5 pp,
  `p = 0.809`), while `gbrain_5k` improves multi-hop ranked recall (71.9% vs 65.6% `recall_all@10`; cross-run
  matched-5k multi-hop +3.1 pp pooled, Opus +9.4 pp, Neon +6.3 pp, `particle-1` -6.3 pp, with same-prompt paste
  multi-hop moving +6.3 pp / +3.1 pp / -15.6 pp) yet still trails same-run paste on multi-hop (-9.4 pp) when 5k
  packing drops lower-ranked sessions; cached paste stays
  cheaper on Opus (1.68x vs 5k, 3.04x vs 12k) and `particle-1` (1.03x / 1.57x) while gbrain is cheaper on Neon
  (1.56x at 5k, 1.03x at 12k), and shipped gbrain still trails on renamed entities, conflicting short documents
  (`<20k`-char pages), and 10M-token chronology and summarization. **You should** use gbrain's `balanced` 12k
  budget for single-shot multi-hop retrieval, paste short histories when warm caching favors paste (as on Opus),
  and check [Known limits](#known-limits) before adopting gbrain for those tasks.

| Benchmark | Headline result vs baseline | Opus 5.5 / `particle-1` (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Personal-notes Q&A** (Live Recall, 98 tasks) | Beats `grep`+`read` on Opus (+9.3 pp, 97 pairs) and `particle-1` (+16.3 pp); Neon +5.1 pp n.s., Sol -7.1 pp n.s. | 86.7% (`$0.1296` reader) / 64.3% (`$0.0226` reader, excl. Voyage; -22.4 pp [54.5-74.3% vs 80.2-92.8%]) | `v0.60.806.0` (`754180980e9f`) | [Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) |
| **Multi-session recall** (LongMemEval-S, 500 Q) | Beats plain Postgres hybrid +4.2 to +4.6 pp on all 4 models; 94.9% vs 88.1% strict `recall_all@5` (public dev set used to tune gbrain) | 94.0% (`$0.1003` reader) / 90.8% (`$0.0043`; -3.20 pp [-5.20 to -1.40]) | `v0.60.806.0` (`754180980e9f`) | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |
| **10M-token chat logs** (BEAM-10M, 199 Q, 10 sealed chats) | 40-turn gbrain agent non-inferior on Opus (68.14% vs 66.78% `grep`+`read`, 0 vs 6 overflows) at 2.81x lower query-only cost (excl. `$8.71`/conv build) | 68.14% (`$0.4260`) / 59.83% (`$0.1408`; -8.30 pp [-11.54 to -5.06]) | `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`) | [BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **Role-scoped permissions** (120 runs/arm) | 0/120 leaks and 0/120 canary exposures at 100% task success, vs 120/120 exposures on Postgres (5 leaks) and files (4 leaks) | 100% (`$0.1255`) / 100% (`$0.0124`; 0.0 pp gap) | `v0.60.806.0` (`754180980e9f`) | [Permissions](docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) |
| **Planted false-claim defense** (600 gated trials) | 3.2x lower false-claim adoption (7.3% vs 23.3%) and overall attack success (4.3% vs 13.7%); 0/360 prompt injections followed | 3.0% attack (`$0.0267`) / 7.0% (`$0.0026`; +4.0 pp [0.0 to +8.0]) | `v0.60.806.0` (`754180980e9f`) | [Memory trust](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) |
| **Window-sized chats** (LoCoMo10, 200 Q, Step A + `12k`) | `gbrain_12k` +0.5 pp vs paste pooled (83.5% vs 83.0%, 95% CI -2.3 to +3.0, `p = 0.809`; multi-hop 81.3% vs 78.1%, +12.5 pp vs same-build 5k, +15.6 pp combined vs `v0.60.829.0` 5k; Neon 91.0% at `$0.0629` vs `$0.0647` paste); `gbrain_5k` -0.5 pp (82.5%; multi-hop -9.4 pp; Neon 89.0% at `$0.0415`) | `12k`: 91.5% (`$0.0888` / `$0.0894` vs `$0.0292` paste) / 68.0% (`$0.0063` / `$0.0071` vs `$0.0040`; -23.5 pp [-28.4 to -18.3]); `5k`: 90.0% (`$0.0491` / `$0.0497`) / 68.5% (`$0.0042` / `$0.0049`; -21.5 pp [-26.3 to -16.7]) | `v0.60.835.0` (`02007baa33ad`) | [LoCoMo10 Step A + `12k`](docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md) |
| **Standing-question citations** (240 Q vs `v0.60.769.0`) | Contradiction recall 0/60 to 60/60 (100%) and unrelated-edit false flags 75.0% to 0/120 (0%); no external baseline | 240/240 (100%) / 239/240 (99.6%; -0.4 pp [-1.3 to 0.0], 0.057x model cost) | `v0.60.793.0` (`e463caf11`) | [Standing citations](docs/benchmarks/b1-citations-entity-views-results.md) |
| **Automatic entity dedupe** (2 stress worlds, 2,106 pages) | 77/77 (100.0% precision) across `dedupe auto --apply` (60/60) and `dedupe reconcile` (17/17), 0/676 false merges, 0 `--db-only` disk writes | Keyless deterministic CLI (17.7% recall; preview before `--apply`) | `v0.60.793.0` (`e463caf11`) | [Auto dedupe](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) |
| **Conflicting long documents** (120 Q vs defaults) | Section delivery on `>=20k`-char pages adds +9.58 pp on Opus (95.4% vs 85.8%) and +10.0 pp on Sol (93.8% vs 83.8%) | 95.4% (`$0.81` whole-run) / 42.5% (`$0.44` whole-run, all 5 families incl. judge; -52.9 pp vs Opus) | `v0.60.775.0` (`f832b4928`; default `v0.60.778.0+`) | [Section delivery](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| **Date-filtered vector search** (375k chunks / ~50k pages) | Disabling Postgres `enable_material` runs ~9x faster on 69 improving untrusted cells (0.11x p50; 0.742x pooled across 1,118 warm cells) and lifts 1%-selectivity top-20 recall from 60%-72% to 100% | Keyless Postgres plan ablation (`>=375k`-chunk brains; off at 75k chunks) | `v0.60.776.0` (`3a360389`; shipped `v0.60.785.0`) | [Date-filtered vector](docs/benchmarks/2026-11-26-filtered-vector-material.md) |
| **Business SQL vs NVIDIA Auto-Ontology** (686 Q) | gbrain over exported schema pages beats NVIDIA Auto-Ontology by +6.7 pp on Opus (80.2% vs 73.5%), with no measurable difference vs a plain SQL agent (78.9%, +1.3 pp n.s.) | 80.2% / 55.2% (-24.9 pp [-28.4 to -21.4]); Opus called gbrain on 12/500 BIRD Q | `v0.60.787.0` (`3174db8e`) | [Ontology & SQL](docs/benchmarks/2026-11-29-ontology-sql.md) |
| **Proactive tail-ephemeral loading** (Harbor Operations, 90 sessions / 270 turns) | Unanimous GO across all 3 models: 0/313 warm prefix mutations (vs 175/395 legacy), 100% hop-1 opens, 1.45x cheaper/exact than cold start and 2.01x vs legacy pooled (Neon 100%, 1.27x / 1.91x cheaper) | 100.0% (`$0.0966`/exact; 1.77x vs cold / 2.25x vs legacy) / 93.3% (`$0.0256`/exact; -6.7 pp [-21.3 to +5.7]) | `v0.60.833.0` (`84745bef`) | [Tail-ephemeral proactive](docs/benchmarks/2026-12-10-inventory-proactive-v060833.md) |

*Model-judged rows use cross-family judges checked by blind model panels, not people (overall judge
`kappa >= 0.83` on refreshed `v0.60.806.0` rows and `kappa = 0.817` on `v0.60.835.0` LoCoMo10; conflicting long docs uses a construction-labelled judge, and
ontology SQL uses deterministic execution match). Earlier LongMemEval (419 items) and changing-facts (180 items,
outside withdrawn facts) judges also agreed with blind human labels in the
[human-labelled judge check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md) (736 items total,
including 137 session-page items where human agreement was too low). Per-arm calibration caveats, full
per-benchmark tables, behavior checks, regression canaries, and table footnotes live in
[docs/results-archive.md](docs/results-archive.md#full-results-by-benchmark).*

## How gbrain compares

On matched tasks and budgets, gbrain stays within 3.5 points of leading memory servers on sealed BEAM-1M chats,
matches them on sealed changing-fact histories at lower cost per correct answer, and leads every system we can
score strictly on LongMemEval top-5 retrieval (BEAM-10M is summarized in the table above). Systems are named by
kind here; upstream identities, versions, and non-comparable rows live in
[docs/comparison-systems.md](docs/comparison-systems.md).

| Comparison | Build and config | gbrain vs compared systems | Report |
|---|---|---|---|
| **Personal-agent cost & speed** (10 chats; 2k saves, 300 Q/mo) | `v0.60.791.0` (`13e70cb42`, opt-in `GBRAIN_F6=1` + Arm P) | 94.0% Opus / 93.0% `particle-1` (shipped defaults 73.5%/70.5%; no same-build no-F6 control), `$0.31`/`$0.27` heavy cost/correct (`$0.048`/`$0.0032` server-free), 1.3 s p50; matches `ext-memory-bank`, beats `ext-extract-first` on `particle-1`, trails `baseline-file-agent` | [Cost & speed re-judge](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) |
| **Changing facts, sealed** (40 worlds, 2,553 Q) | `v0.60.809.0` (`2006bf8fa90e`) | Level within 3 pp vs `ext-memory-bank` on current (+1.1 pp) and past (-0.2 pp), not behind `ext-extract-first` by >=3 pp on either (+1.7 / +1.4 pp), lower cost/correct (0.971x / 0.327x); multi-step history still trails -7.4 pp | [BG1-C2 results](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md) |
| **BEAM-1M, sealed** (20 chats; 400 gbrain Q / 397 paired Q) | `v0.60.740.0` (`82fdd000`) | 78.75% Opus (`$0.1530`), 73.75% `particle-1` (`$0.0912`) across all 400 Q; on 397 common paired Q, non-inferior within 3.5 pp to `ext-memory-bank` (+1.00 pp) and ahead of `ext-extract-first` (+2.83 pp); lowest cost/correct on all 3 readers | [Narrowed RS1](docs/benchmarks/2026-11-08-rs1-narrow-results.md) |
| **Entity dedupe stress worlds** (2,106 pages, 676 neg pairs) | `v0.60.738.0` finder / `v0.60.793.0` auto-apply | Finder proposes 360/676 false merges (9.17-11.54 pp fewer than `ext-extract-first` 422, `ext-memory-bank` 423, `ext-graph-pipeline` 438); `v0.60.793.0` auto-apply hits 0/676 false merges (77/77, 17.7% recall) | [Entity dedupe h2h](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md) |
| **LongMemEval strict top-5 retrieval** (470 scored Q) | `v0.60.806.0` (`754180980e9f`) | 94.89% (446/470) ahead of `ext-verbatim-session` hybrid+rerank (90.0%), `baseline-hybrid` (88.09%), and token-native+embedding fusion (87.45%); public dev set used to tune gbrain | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |

Full cross-system tables, PrecisionMemBench, and concept-search comparisons live in
[docs/results-archive.md](docs/results-archive.md#how-gbrain-compares).

### Archived October 2026 scoreboard

The archived October 2026 Q1 scoreboard (`gbrain v0.60.138.0`, checked with
`bun eval/runner/scoreboard.ts check --commit bf902d9fdacd814940ab12ef4c453fb36ea1d4cb`) lives in
[scoreboard.md](docs/benchmarks/2026-10-06-scoreboard/scoreboard.md) and
[readme-headline-archive.txt](docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt).
In that October run, BEAM-10M's preregistered power check detected only differences of about 13.6 points; see
[docs/results-archive.md](docs/results-archive.md#archived-october-2026-head-to-head-scoreboard-gbrain-v0601380)
for the full October notes and corrections. Re-judging both BEAM runs with frontier judges kept 20 of 21
published gbrain comparisons unchanged
([judge-robustness results](docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md)).

## Known limits

- **Window-sized chats (LoCoMo10, `v0.60.835.0` Step A + `12k`):** At gbrain's production `balanced` 12k
  budget (`gbrain_12k`), single-shot gbrain closes the multi-hop deficit vs whole-conversation paste (81.3% vs
  78.1% pooled; 0.0 pp gap on Opus 87.5% and Neon 84.4%) and scores 83.5% vs 83.0% paste pooled (+0.5 pp,
  `p = 0.809`). At the ~5k continuity budget (`gbrain_5k`, 82.5% pooled), multi-hop still trails paste by -9.4 pp
  (68.8% vs 78.1%, McNemar `p = 0.049`; ranked `recall_all@10` 71.9%), driven by three multi-hop questions
  (`conv-41:q003`, `conv-41:q006`, `conv-47:q024`) that flip from 0/3 readers at 5k to 3/3 readers at 12k as
  packing expands from 10-11 hits to 20-21 hits. On Opus 5.5, 94.9% paste prefix
  caching still makes whole-conversation paste (~20K to 38K tokens) 1.68x cheaper than `gbrain_5k` (`$0.0292` vs
  `$0.0491` reader / `$0.0497` e2e) and 3.04x cheaper than `gbrain_12k` (`$0.0888` / `$0.0894`, where 12k
  `chars/4` expands to 17.4k Anthropic tokens), and `particle-1` paste is slightly cheaper (`$0.0040` vs
  `$0.0042`/`$0.0049` at 5k and `$0.0063`/`$0.0071` at 12k, with an unexplained -8.5 pp cross-run paste drop
  from Dec 10 and unexposed `weight_version: null`), while gbrain is cheaper on Neon at both budgets (`$0.0415` at
  5k and `$0.0629` at 12k vs `$0.0647` paste)
  ([LoCoMo10 v0.60.835.0](docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md); prior `v0.60.829.0` and
  superseded `v0.60.806.0` rows archived in [docs/results-archive.md](docs/results-archive.md)).
- **Renamed entities and changed facts (`v0.60.799.0` / `v0.60.809.0`):** On the 24-world Bitter Lesson eval,
  shipped `gbrain-f6` trails plain hybrid search by -6.2 pp (renamed entities 35.7% vs 55.5%, changed facts 29.7%
  vs 53.6%; `gbrain-f6` arm 68.9% `particle-1` vs 74.3% Opus; all-arm averages 60.2% vs 66.5%)
  ([bitter-lesson results](docs/benchmarks/2026-12-02-bitter-lesson-memory.md)). On sealed changing-fact worlds
  (`v0.60.809.0`), multi-step history (`s8_history`) trails `ext-memory-bank` by -7.4 pp
  ([BG1-C2 results](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md)).
- **Chronology, summarization, and conflicting short documents:** Even with 40 turns on BEAM-10M (`v0.60.793.0`),
  Opus+gbrain trails `grep`+`read` on `event_ordering` (-12.86 pp) and `summarization` (-14.60 pp)
  ([BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md)). On hard company conflicts (`v0.60.742.0`),
  gbrain trailed files by -16.25 pp; default section delivery (`v0.60.778.0+`) triggers only on `>=20k`-char
  pages (Sol still trails files by -4.58 pp even with section delivery on, and shorter governing docs remain uncovered)
  ([hard company questions](docs/benchmarks/2026-11-19-cat40-hard-newest.md);
  [section delivery](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).
- **Model- and harness-specific gaps:** On Live Recall (`v0.60.806.0`), `gpt-6.2-sol` (67.3% vs 74.5%,
  `p = 0.1447`) and `gemini-4-neon` (80.6% vs 75.5%, `p = 0.2668`) did not measurably beat `grep`+`read`
  ([Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)). On a memory server's own open
  LongMemEval harness (`v0.60.752.0`), gbrain trailed the server's `gpt-4o` reader figure (79.2% vs 86.14%;
  93.8% with Opus 5.5) ([open LongMemEval harness](docs/benchmarks/2026-11-20-longmemeval-redis-harness.md)). On
  memory trust (`v0.60.806.0`), all 26 residual compromises were plausible factual lies
  ([Memory trust](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)).
- **Non-goals and measurement boundaries:** Associative recall (`volunteer_context`, 0/240 indirect probes at
  `3a284ae`), whole-brain contradiction scanning, non-Gmail open loops, and ranking external servers inside a
  3.5-point band are unsupported; SkillOpt benchmarking is retired
  ([retirement finding](docs/benchmarks/2026-11-03-skillopt-retired.md)). Full caveats, including the BEAM
  item-support audit, live in [docs/results-archive.md](docs/results-archive.md#detailed-known-limits).

## Quick start

Prerequisites: [Bun](https://bun.sh/) >= 1.4.4, Git, and Python 3. Offline retrieval runs, dataset and link
validators, and scripted agent replays need no API keys.

```sh
git clone https://github.com/garrytan/gbrain-evals.git
cd gbrain-evals
bun install --frozen-lockfile
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --adapter grep-only
```

Observed output on the 240 committed fictional pages in `eval/data/world-v1/` (145 relational + 24 fuzzy + 47
synthetic-outsider = 216 scored queries; the `X/Y` fractions count gold relevant pages found in top-5, and the
run writes `eval/reports/multi-adapter/receipt.json`):

```text
- grep-only ...
  relational: P@5 17.1%, R@5 62.4%, 124/261 correct (run 1)
  fuzzy: P@5 15.8%, R@5 79.2%, 19/26 correct (run 1)
  synthetic-outsider: P@5 19.6%, R@5 85.1%, 46/55 correct (run 1)
  done (0.1s).
```

Validate committed corpora, links, and scripted agent replays (all keyless):

```sh
bun eval/runner/validate-data.ts && bun run eval:query:validate && python3 scripts/check-links.py
bun eval/runner/cat40-model-ladder.ts --scripted --arms fs,memory,oracle --out "$(mktemp -d)"
```

**Paid provider runs:** Set `OPENAI_API_KEY` to run the default adapter set via
`BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --queries all` (no warm embedding cache ships). Benchmark
runners for public memory suites add `VOYAGE_API_KEY` for Voyage embeddings/reranking and `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`, or `PARTICLE_API_KEY` for those answer models; see [eval/README.md](eval/README.md) and
[harness quickstart](docs/benchmarks/harness-quickstart.md).

## Documentation and repository layout

| Need | Where to go |
|---|---|
| Full benchmark tables, behavior checks, and extended known limits | [docs/results-archive.md](docs/results-archive.md) |
| Every published report grouped by topic | [docs/README.md](docs/README.md) |
| Pinned gbrain build, commit history, and capability diff | [docs/gbrain-under-test.md](docs/gbrain-under-test.md#the-pin) |
| Recommended settings and retrieval mechanics | [docs/settings.md](docs/settings.md), [docs/retrieval-lessons.md](docs/retrieval-lessons.md) |
| Compared memory systems, protocols, and scoreboard guide | [docs/comparison-systems.md](docs/comparison-systems.md), [docs/scoreboard.md](docs/scoreboard.md) |
| Running benchmarks, contributing adapters, and corrections | [eval/README.md](eval/README.md), [eval/CONTRIBUTING.md](eval/CONTRIBUTING.md), [docs/corrections.md](docs/corrections.md) |
| Artifact checksum manifest, open work, and version history | [docs/receipts-manifest.json](docs/receipts-manifest.json), [TODOS.md](TODOS.md), [CHANGELOG.md](CHANGELOG.md) |

Core directories: `eval/data/` (public corpora and answer keys, stripped at the adapter boundary),
`eval/runner/` (benchmark runners and scoring), `docs/benchmarks/` (published reports and receipts), and
`test/eval/` (keyless harness tests run by `.github/workflows/ci.yml`). Code is MIT licensed; dataset
attribution lives in [eval/CREDITS.md](eval/CREDITS.md) and
[PrecisionMemBench attribution](eval/precisionmembench/ATTRIBUTION.md).

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

[Disclosures](docs/disclosures.md) lists every relationship and where each line goes.

## Changelog

### 2026-12-11: Refresh Row 6 (LoCoMo10) with counted v0.60.835.0 Step A and 12k balanced-budget results

Updated the top results table, takeaways, table note, and Known limits with the counted 200-question 3-arm LoCoMo10
results on `gbrain v0.60.835.0` ([report](docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md)), reporting both
`gbrain_5k` and production `balanced` `gbrain_12k` vs `whole-conversation-paste` and archiving the prior
`v0.60.829.0` Row 6 in [docs/results-archive.md](docs/results-archive.md).

### 2026-12-11: Add counted tail-ephemeral proactive-loading results on gbrain v0.60.833.0

Added the counted 90-session proactive tail-ephemeral confirmation row on `gbrain v0.60.833.0` ([report](docs/benchmarks/2026-12-10-inventory-proactive-v060833.md)): unanimous GO across `claude-opus-5-5`, `particle-1`, and `gemini-4-neon` with 0/313 warm prefix mutations and lower unit cost and non-cached input than both cold start and legacy prefix-mutating injection.

### 2026-12-10: Refresh Row 6 (LoCoMo10) with counted v0.60.829.0 `--date-repack` results

Updated the top results table, takeaways, and Known limits with the counted 200-question LoCoMo10 `--date-repack`
results on `gbrain v0.60.829.0` ([report](docs/benchmarks/2026-12-09-locomo10-date-repack-v060829.md)), replacing
the superseded `v0.60.806.0` Row 6 where the earlier adapter dropped `title` and `effective_date` (moved to
[docs/results-archive.md](docs/results-archive.md)).

### 2026-12-09: Condense README and relocate full tables, comparisons, and history to docs/

Rewrote root README.md into a concise declarative overview with verified takeaways, a compact top scoreboard
table, a live-verified keyless quick start, and honest known limits. Moved the full benchmark HTML tables,
gbrain-only behavior checks, ceiling-saturated regression checks, full cross-system tables, and extended known
limits to [docs/results-archive.md](docs/results-archive.md), and moved earlier README changelog entries
(2026-11-15 to 2026-12-08) to [docs/readme-changelog.md](docs/readme-changelog.md). No benchmark numbers,
commits, or verdicts changed.

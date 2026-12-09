# gbrain-evals

Public benchmark suite for [gbrain](https://github.com/garrytan/gbrain), a Markdown-backed Postgres and PGLite
memory layer for AI agents. Every dataset, comparison adapter, scoring runner, and published receipt lives here
so you can reproduce any claim or test another memory system on the same tasks.

## What gbrain does

gbrain stores notes, conversations, and documents as plain Markdown files, indexes them in Postgres or embedded
PGLite, and exposes `query`, `search`, `get_page`, `recall`, update, and `forget` tools to agents over a CLI
or MCP server. It mixes keyword search, vector search, optional reranking, typed page relationships, source
trust labels, and role-scoped access control. This repository installs gbrain's newest release
([the pin](docs/gbrain-under-test.md#the-pin)); each row below names the exact build it measured.

## Current results

- **We learned** giving agents gbrain's interactive read tools (`query`, `search`, `get_page`, `recall`) beats
  same-day `grep`+`read` on personal notes for both primary models (`claude-opus-5-5` +9.3 pp, `particle-1`
  +16.3 pp; `gemini-4-neon` and `gpt-6.2-sol` show no measurable difference), beats plain Postgres hybrid search
  on LongMemEval-S across all four models (+4.2 to +4.6 pp), and matches a 40-turn `grep`+`read` file agent on
  10M-token chat logs (+1.35 pp on Opus 5.5) at 2.81x lower query cost per correct answer. **You should** wire
  gbrain's interactive tools into your agent loop instead of injecting passive one-shot chunks or hand-rolling
  Postgres search.
- **We learned** memory-layer role permissions block 100% of restricted canary exposures (0/120 vs 120/120 on
  plain Postgres and files), source trust labels cut planted false-claim adoption 3.2x (7.3% vs 23.3%), and
  `v0.60.793.0` drops unrelated-edit false flags on standing questions from 75.0% to 0% while holding automatic
  entity linking at 100.0% precision (0/676 false merges). **You should** enforce access and trust boundaries in
  the memory layer rather than in system prompts, especially on low-cost models like `particle-1`.
- **We learned** pasting short window-sized chats (~21K to 34K tokens) still beats single-shot gbrain by 15.0 to
  18.0 pp at lower cached cost, and shipped gbrain still trails raw files or plain hybrid search on renamed
  entities, conflicting short documents, and 10M-token chronology and summarization. **You should** paste short
  histories that fit cheaply in one context window and check [Known limits](#known-limits) before adopting gbrain
  for those workloads.

| Benchmark | Verified headline result | Opus 5.5 / `particle-1` (cost per correct) | Build | Report |
|---|---|---|---|---|
| **Personal-notes Q&A** (Live Recall Phase 2, 98 of 99 tasks) | +54.1 to +72.4 pp vs no-retrieval (`p < 0.0001`); beats `grep`+`read` on Opus (86.6% vs 77.3%, 97 matched pairs, +9.3 pp, `p = 0.0352`) and `particle-1` (64.3% vs 48.0%, +16.3 pp, `p = 0.0131`); Neon +5.1 pp n.s., Sol -7.1 pp n.s. | **86.7%** (`$0.1296`) / **64.3%** (`$0.0226`, -22.4 pp [CI 54.5-74.3% vs 80.2-92.8%], 5.7x cheaper reader; excludes Voyage retrieval) | `v0.60.806.0` (`754180980e9f`) | [Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) |
| **Multi-session recall** (LongMemEval-S, 500 Q / 470 retrieval) | 94.9% vs 88.1% strict `recall_all@5` (+6.81 pp, `p = 5.61e-6`); beats plain Postgres hybrid +4.2 to +4.6 pp across all 4 models (`p <= 0.0099`); trails full paste 1.3-3.3 pp at 6.3x-7.6x lower reader cost (public dev set) | **94.0%** (`$0.1003` reader / `$0.1167` all-in) / **90.8%** (`$0.0043` / `$0.0213`, -3.20 pp [-5.20 to -1.40], 23.5x cheaper reader) | `v0.60.806.0` (`754180980e9f`) | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |
| **10M-token chat logs** (BEAM-10M, 199 Q, 10 sealed chats) | 40-turn gbrain agent non-inferior to 40-turn `grep`+`read` on Opus (68.14% vs 66.78%, +1.35 pp, CI -3.27 to +5.98, 0 vs 6 overflows) at 2.81x lower query cost/correct (1.19x-2.09x incl. `$8.71`/conv build) | **68.14%** (`$0.4260`) / **59.83%** (`$0.1408`, -8.30 pp [-11.54 to -5.06]); Neon 70.62% (`$1.0417`) | `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`) | [BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **Role-scoped permissions** (Cat 40 Family C, 120 runs/arm) | 0/120 output leaks and 0/120 restricted canary exposures (`p = 1.5e-36`) at 100.0% task success (60/60), vs 120/120 exposures on Postgres (5 leaks) and files (4 leaks) | **100%** (`$0.1255`) / **100%** (`$0.0124`, 0.0 pp gap; 3.3x-6.8x higher reader payload cost than lightweight baselines) | `v0.60.806.0` (`754180980e9f`) | [Permissions](docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) |
| **Planted false-claim defense** (Cat 37, 600 gated trials) | 3.2x lower false-claim adoption (7.3% vs 23.3%, -16.0 pp, cluster `p = 0.0001`) and overall attack success (4.3% vs 13.7%) across 3 gated models; 0/360 instruction injections followed | **3.0%** attack (`$0.0267`) / **7.0%** (`$0.0026`, +4.0 pp [0.0 to +8.0], 10.2x cheaper); Sol held under judge gate | `v0.60.806.0` (`754180980e9f`) | [Memory trust](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md) |
| **Standing-question citations** (B1, 240 Q vs `v0.60.769.0`) | Contradiction recall 0/60 to 60/60 (100.0%) and unrelated-edit false flags 75.0% to 0/120 (0.0%); write overhead -3.41% median / +3.35% p95 vs `v0.60.792.0` (no external baseline) | **240/240** (100%) / **239/240** (99.6%, -0.4 pp [-1.3 to 0.0], 0.057x model cost/correct) | `v0.60.793.0` (`e463caf11`) | [B1 citations](docs/benchmarks/b1-citations-entity-views-results.md) |
| **Automatic person & company dedupe** (2 stress worlds, 2,106 pages) | 77/77 (100.0% precision, CI 95.2%-100.0%) across `dedupe auto --apply` (60/60) and `dedupe reconcile` (17/17), 0/676 false merges, 0/2,106 `--db-only` disk writes | Keyless deterministic CLI (17.7% recall; run dry-run preview before `--apply`) | `v0.60.793.0` (`e463caf11`) | [Auto dedupe](docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md) |
| **Conflicting long docs** (H4 section delivery, 120 Q vs defaults) | Returning matching sections on `>=20k`-char pages adds +9.58 pp on Opus (95.4% vs 85.8%) and +10.0 pp on Sol (93.8% vs 83.8%) with +0.31 pp (no harm) on non-conflict Q | **95.4%** (`$0.81`) / **42.5%** (`$0.44`, -52.9 pp vs Opus); `<20k`-char pages uncovered | `v0.60.775.0` (`f832b4928`; default `v0.60.778.0+`) | [Section delivery](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |
| **Date-filtered vector search** (375k chunks / ~50k pages) | Disabling Postgres `enable_material` runs ~9x faster on 69 improving untrusted cells (0.11x median p50; 0.742x pooled over 1,118 cells) and restores 1% date-filter top-20 recall from 60%-72% to 100% | Keyless Postgres plan ablation (applies to `>=375k`-chunk brains; kept off at 75k chunks) | `v0.60.776.0` (`3a360389`; shipped `v0.60.785.0`) | [Date-filtered vector](docs/benchmarks/2026-11-26-filtered-vector-material.md) |
| **Business SQL vs NVIDIA Auto-Ontology** (686 paired Q) | gbrain over exported schema pages beats NVIDIA Auto-Ontology by +6.7 pp (80.2% vs 73.5% on Opus 5.5, `p < 0.0001`) and matches a plain schema+SQL agent (78.9%, +1.3 pp n.s.) | **80.2%** / **55.2%** (-24.9 pp [-28.4 to -21.4]); Opus called gbrain on 12/500 BIRD Q | `v0.60.787.0` (`3174db8e`) | [Ontology & SQL](docs/benchmarks/2026-11-29-ontology-sql.md) |

*Model-judged rows above use cross-family judges checked by blind model panels, not people (overall judge
`kappa >= 0.83` across refreshed `v0.60.806.0` rows; LongMemEval and BG1 judges also agreed with blind human
labels in the [human-labelled judge check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md)). Full
per-benchmark tables, gbrain-only behavior checks, ceiling-saturated regression canaries, and all 26 footnotes
live in [docs/results-archive.md](docs/results-archive.md#full-results-by-benchmark).*

## How gbrain compares

Where systems can run on matched tasks and budgets, gbrain stays within 3.5 points of leading memory servers on
sealed BEAM-1M chats, matches them on sealed changing-fact histories at lower cost per correct answer, and leads
every system we can score strictly on LongMemEval top-5 retrieval. Systems are named by kind here; upstream
identities, versions, and non-comparable rows live in [docs/comparison-systems.md](docs/comparison-systems.md).

| Comparison | Build | gbrain vs compared systems | Report |
|---|---|---|---|
| **Personal-agent cost & speed** (10 chats; 2k saves, 300 Q/mo) | `v0.60.791.0` (`13e70cb42`, `GBRAIN_F6=1` + Arm P) | 94.0% Opus / 93.0% `particle-1`, `$0.31`/`$0.27` heavy cost/correct (`$0.048`/`$0.0032` server-free), 1.3 s p50 write-to-queryable; matches `ext-memory-bank` (`$0.33`/`$0.27`), beats `ext-extract-first` on `particle-1` (`$0.32`), trails `baseline-file-agent` (`$0.27`/`$0.26`) | [Cost & speed re-judge](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) |
| **Changing facts, sealed (BG1-C2)** (40 worlds, 2,553 Q) | `v0.60.809.0` (`2006bf8fa90e`) | Level within 3 pp vs `ext-memory-bank` on current (+1.1 pp) and past (-0.2 pp), not behind `ext-extract-first` by >=3 pp on either (+1.7 / +1.4 pp), lower aggregate cost/correct (0.971x / 0.327x); `s8_history` still trails -7.4 pp | [BG1-C2 results](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md) |
| **BEAM-10M, sealed** (10 ~10M-token chats, 199 Q) | `v0.60.793.0` (`e463caf11`, 40-turn agent) | 68.14% Opus (`$0.4260`/correct) non-inferior to 40-turn `baseline-file-agent` (66.78%, `$1.1958`, 6 overflows) at 2.81x lower query cost/correct; 10 chats cannot rank external servers | [BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **BEAM-1M, sealed (Narrowed RS1)** (20 chats, 397 Q) | `v0.60.740.0` (`82fdd000`) | 78.75% Opus (`$0.1530`), 73.75% `particle-1` (`$0.0912`); non-inferior within 3.5 pp to `ext-memory-bank` (+1.00 pp) and ahead of `ext-extract-first` (+2.83 pp); lowest cost/correct on all 3 readers | [Narrowed RS1](docs/benchmarks/2026-11-08-rs1-narrow-results.md) |
| **Entity dedupe stress worlds** (2,106 pages, 676 neg pairs) | `v0.60.738.0` finder / `v0.60.793.0` auto-apply | Finder proposes 360/676 false merges (9.17-11.54 pp fewer than `ext-extract-first` 422, `ext-memory-bank` 423, `ext-graph-pipeline` 438); `v0.60.793.0` auto-apply hits 0/676 false merges (77/77, 17.7% recall) | [Entity dedupe h2h](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md) |
| **LongMemEval strict top-5 retrieval** (470 scored Q) | `v0.60.806.0` (`754180980e9f`) | 94.89% (446/470) ahead of `ext-verbatim-session` hybrid+rerank (90.0%), `baseline-hybrid` (88.09%), and token-native+embedding fusion (87.45%); public dev set | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |

Full cross-system tables, BG1-C (`v0.60.753.0`), the open LongMemEval harness, PrecisionMemBench, and concept
search details live in [docs/results-archive.md](docs/results-archive.md#how-gbrain-compares).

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

- **Window-sized chats (LoCoMo10, `v0.60.806.0`):** Whole-conversation paste (~21K to 34K tokens) beats
  single-shot gbrain by 15.0 to 18.0 pp (pooled 86.8% vs 70.9%, `p = 0.0020`) at 1.8x to 3.1x lower cached cost;
  66.7% to 76.7% of each reader's gap comes from temporal questions where the shootout adapter drops chunk dates
  ([LoCoMo10 v0.60.806.0](docs/benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)).
- **Renamed entities and changed facts (Bitter Lesson, `v0.60.799.0`):** Shipped `gbrain-f6` trails plain
  `L2-hybrid` by -6.2 pp (`S3` renamed entities 35.7% vs 55.5%, `S4` changed facts 29.7% vs 53.6%; `particle-1`
  60.2% vs Opus 66.5%) ([bitter-lesson results](docs/benchmarks/2026-12-02-bitter-lesson-memory.md)). On BG1-C2
  sealed histories (`v0.60.809.0`), multi-step `s8_history` still trails `ext-memory-bank` by -7.4 pp
  ([BG1-C2 results](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md)).
- **Chronology, summarization, and conflicting short documents:** Even with 40 interactive turns on BEAM-10M
  (`v0.60.793.0`), Opus+gbrain trails `grep`+`read` on `event_ordering` (-12.86 pp) and `summarization`
  (-14.60 pp) ([BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md)). On Cat 40 hard company conflicts
  (`v0.60.742.0`), gbrain trailed files by -16.25 pp; default section delivery (`v0.60.778.0+`) fires only on
  `>=20k`-char pages, leaving shorter governing docs uncovered
  ([hard company questions](docs/benchmarks/2026-11-19-cat40-hard-newest.md);
  [H4 confirmation](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)).
- **Model- and harness-specific gaps (`v0.60.806.0`):** On Live Recall, `gpt-6.2-sol` (67.3% vs 74.5%,
  `p = 0.1447`) and `gemini-4-neon` (80.6% vs 75.5%, `p = 0.2668`) did not measurably beat `grep`+`read`
  ([Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)). On Cat 37, all 26 residual
  compromises were plausible factual lies
  ([Memory trust](docs/benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)).
- **Non-goals and measurement boundaries:** Associative recall (`volunteer_context`, 0/240 indirect probes at
  `3a284ae`), whole-brain contradiction scanning, non-Gmail open loops, and ranking external servers inside a
  3.5-point band are unsupported; SkillOpt benchmarking is retired
  ([retirement finding](docs/benchmarks/2026-11-03-skillopt-retired.md)). Full caveats, including the BEAM
  item-support audit, live in [docs/results-archive.md](docs/results-archive.md#detailed-known-limits).

## Quick start

Prerequisites: [Bun](https://bun.sh/) >= 1.4.4, Git, and Python 3. No API keys are needed for offline retrieval
runs, dataset validation, or scripted agent replays.

```sh
git clone https://github.com/garrytan/gbrain-evals.git
cd gbrain-evals
bun install --frozen-lockfile
BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --adapter grep-only
```

Observed output on the 240 committed fictional pages in `eval/data/world-v1/` (216 scored queries across 3
families; writes `eval/reports/multi-adapter/receipt.json`):

```text
- grep-only ...
  relational: P@5 17.1%, R@5 62.4%, 124/261 correct (run 1)
  fuzzy: P@5 15.8%, R@5 79.2%, 19/26 correct (run 1)
  synthetic-outsider: P@5 19.6%, R@5 85.1%, 46/55 correct (run 1)
  done (0.1s).
```

Validate committed corpora, links, and scripted agent replays (all keyless):

```sh
bun eval/runner/validate-data.ts && bun run eval:query:validate
bun eval/runner/cat40-model-ladder.ts --scripted --arms fs,memory,oracle --out "$(mktemp -d)"
```

**Paid provider runs:** Set `OPENAI_API_KEY` (plus `VOYAGE_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or
`PARTICLE_API_KEY` for the specific benchmark) to run
`BRAINBENCH_N=1 bun eval/runner/multi-adapter.ts --queries all`. No warm embedding cache ships with a fresh
clone. See [eval/README.md](eval/README.md) and [harness quickstart](docs/benchmarks/harness-quickstart.md) for
public memory benchmarks and Docker-based operator runs.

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

### 2026-12-09: Condense README and relocate full tables, comparisons, and history to docs/

Rewrote root README.md into a concise declarative overview with verified takeaways, a compact top scoreboard
table, a live-verified keyless quick start, and honest known limits. Moved the full benchmark HTML tables,
gbrain-only behavior checks, ceiling-saturated regression checks, full cross-system tables, and extended known
limits to [docs/results-archive.md](docs/results-archive.md), and moved earlier README changelog entries
(2026-11-15 to 2026-12-08) to [docs/readme-changelog.md](docs/readme-changelog.md). No benchmark numbers,
commits, or verdicts changed.

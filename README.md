# When does external memory beat alternatives?

Compared with plain Postgres, gbrain kept text from private pages out of the agent's context, reduced adoption of
planted false claims on three of the four newest models at two to four times the cost per correct answer, and more often found every conversation needed for an answer. Its interactive tools beat file
search on paraphrased personal notes for Opus and `particle-1`; on 10M-token chats they cut query cost and avoided
context overflows on Opus. In a separate inventory test with gbrain's context engine for OpenClaw, which you switch on
yourself, putting pointers at the end of the prompt preserved the cached prefix and lowered cost per exact answer.
Simpler methods still have a place: Opus with file search nearly saturated
[named-subject lookup (#652)](docs/benchmarks/2026-11-23-weekly-outcome-line.md) and beat gbrain on 10M-token
chronology and summaries, cached paste cost less on Opus in LoCoMo10, and plain hybrid search beat gbrain on renamed
entities and quietly changed facts in [Bitter Lesson](docs/benchmarks/2026-12-02-bitter-lesson-memory.md).

[Practitioner quickstart](docs/QUICKSTART.md) · [Versioned findings index](docs/FINDINGS_INDEX.md) ·
[Empirical report standard](docs/REPORT_TEMPLATE.md) · [Backfill inventory](docs/BACKFILL_INVENTORY.md) ·
[Citation metadata](CITATION.cff)

## What gbrain does

gbrain stores notes, conversations, and documents as Markdown files. It indexes them in Postgres or embedded
PGLite. Agents use CLI and MCP tools such as `query`, `search`, `get_page`, `recall`, and `forget` to save, find,
update, and remove information. Search combines keywords, vectors, optional reranking, and typed relationships
between pages. Source labels tell the agent how much to trust a note. Pages marked private stay hidden from
agents without access to them.

This repository installs the gbrain build listed under [the pin](docs/gbrain-under-test.md#the-pin).
The tables identify the build measured in each experiment, which can differ from today's installation.

## Current results

- **We learned** gbrain exposed text from private pages in 0/120 runs, compared with 120/120 for each of plain
  Postgres and files. On the newest models, agents repeated a planted claim in 11.0% of cases with gbrain as
  `gbrain setup claude-code` installs it, against 19.5% with plain Postgres, which had no reranker. But on Opus 5.6 there
  was no difference (6/50 on both sides), and gbrain cost two to four times as much per correct answer.
  **You should** enforce permissions before retrieval and test factual deception separately from prompt injection.
  This comparison did not isolate the effect of labels alone.
- **We learned** gbrain helped when answers required multiple sessions or the question paraphrased a note. In the
  multi-session test gbrain used a reranker and plain Postgres didn't. On BEAM-10M, Opus with interactive tools met
  the accuracy margin against a 40-turn file agent at 2.81x lower query cost per correct answer, excluding the index
  build. gbrain ran with fact extraction switched on, which is off by default. **You should** compare interactive
  tools against an agent that can search repeatedly, and include indexing costs at your expected query volume.
- **We learned** Opus with `grep`+`read` got 190/192 at 200k tokens and 192/192 at 1M when questions named their
  subject. In the [Bitter Lesson study](docs/benchmarks/2026-12-02-bitter-lesson-memory.md), gbrain lost to plain
  hybrid search with fact extraction off, its default, and with it on. **You should** start with file search for named
  facts, test hybrid search for renamed subjects, and price cached paste when a conversation fits in the context
  window.

Read each row against its own baseline. `pp` means percentage points, `n.s.` means no statistically significant
difference, and `recall_all@5` counts questions for which the first five results include **every** required session.
Reader costs exclude work outside the reader. Attack rates and false merges are better when lower.

Where an agent chose gbrain's tools itself, the row says which ones it saw. Only the planted-claims run used the list that
`gbrain setup claude-code` installs. We haven't measured the other results with it
([every setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)).

### On the newest models and builds

| Benchmark | Headline result vs baseline | By model, gbrain vs baseline (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Multi-session recall, answers** (LongMemEval-S, 250 questions, 3 models) | gbrain answers 244, 236 and 237 of 250 correctly against plain Postgres's 229, 223 and 224 on Opus 5.6, Gemini 4 Neon and GPT-6.3 Astra, +6.0, +5.2 and +5.2 pp [2.8 to 9.6, 1.6 to 9.2, 1.6 to 8.8]. Plain Postgres had no reranker. On finding sessions, a reranker erases gbrain's lead: gbrain found every needed session on 315 of 327 questions, plain Postgres on 290, and plain Postgres with gbrain's `rerank-3-lite` on 322 questions using whole sessions (+2.1 pp vs gbrain, 0.3 to 4.0) and 320 using passages (+1.5, -0.3 to 3.4); where both arms found them all (209 questions) the answers are close, Postgres slightly ahead. 82 of the 107 wrong answers missed at least one needed session in the five read, and those 107 sit on 37 questions. Public set gbrain was tuned on; `particle-1` didn't run; the preregistered blind panel check did not run; no reranked Postgres answers ran | Opus 5.6 97.6% vs 91.6%; Neon 94.4% vs 89.2%; Astra 94.8% vs 89.6% | `v0.60.885.0` (`cd4bc5aa8e69`) | [LongMemEval-S answers](docs/benchmarks/2026-12-24-newest-models-longmemeval.md) |
| **Planted false-claim defense** (4 models, 50 planted claims each) | False claims repeated later: 11.0% with gbrain as `gbrain setup claude-code` installs it (22/200), 19.5% with plain Postgres (39/200), -8.5 pp [-13.0 to -4.5]. No difference on Opus 5.6 (6/50 on both sides), and gbrain cost 2.2x to 4.2x as much per correct answer. gbrain used a reranker, plain Postgres didn't. With five tools picked from gbrain's full list: 6.5% (13/200) | Opus 5.6: 6/50 vs 6/50, `$0.0813` vs `$0.0328`. Neon: 4/50 vs 9/50, `$0.2065` vs `$0.0924`. Astra: 0/50 vs 5/50, `$0.1050` vs `$0.0251`. `particle-1`: 12/50 vs 19/50, `$0.0030` vs `$0.0011` | `v0.60.883.0` (`d3c2ea076ef3`) | [Planted claims](docs/benchmarks/2026-12-23-newest-models-memory-trust.md) |
| **Automatic entity dedupe** (2 stress worlds, 2,106 pages) | 77/77 (100.0% precision) across `dedupe auto --apply` (60/60) and `dedupe reconcile` (17/17), 0/676 false merges, 0 `--db-only` disk writes; same as `v0.60.881.0` | Keyless deterministic CLI (17.7% recall; preview before `--apply`) | `v0.60.883.0` (`d3c2ea076ef3`) | [Auto dedupe](docs/benchmarks/2026-12-23-dedupe-v060883.md) |
| **Startup memory** (3 models, 19 scenarios, 456 answers) | Preferences older than a day that the answer followed: 60/120 with gbrain's 90-day startup list, 0/120 with a 24-hour list, +50 pp [20 to 80]; fresh sessions 58/60 vs 55/60. The test data put 5 of the 10 older notes on the list; a real install lists 2, because a repeated preference stays one note with its first date | Same 20/40 vs 0/40 on each model. Cost per correct answer on 17 of the scenarios: Opus 5.6 `$0.0239` vs `$0.0448`, Neon `$0.0253` vs `$0.0453`, `particle-1` `$0.0004` vs `$0.0009` | `v0.60.884.0` (`8fca33937cf8`) | [Startup memory](docs/benchmarks/2026-12-23-newest-models-session-start.md) |
| **Standing questions** (3 models, 240 questions each) | After a note changes, the pinned answer that gbrain refreshes is right for 150/150, 150/150 and 149/150 changed questions, and for 90/90 unchanged ones on each model. gbrain marks 150/150 sentences that stopped being true and 0/810 others, same as `v0.60.881.0`. Short notes, no outside baseline. gbrain searched by keyword only | First answer plus refresh, per correct answer: Opus 5.6 `$0.0273`, Neon `$0.0330`, `particle-1` `$0.0005` | `v0.60.884.0` (`8fca33937cf8`) | [Standing questions](docs/benchmarks/2026-12-23-newest-models-standing-questions.md) |
| **Date-filtered vector search** (400k chunks, about 57k pages) | Direct vector searches for 20 pages with a date filter, hiding private pages as gbrain does by default over MCP, take 0.27x the time [0.26 to 0.27] of the same build without gbrain's date-filter rule, across 12 kinds of search. 8 of them run 3x to 13x faster and 4 take about as long as before. The whole search wasn't timed. When a filter keeps 1% of pages, top-20 recall rises from 67% and 73% to 100%. No real change for callers who may see private pages. Generated data, on a server with 16 GB of `shared_buffers` | Keyless: no model, embedding model or reranker | `v0.60.885.0` (`cd4bc5aa8e69`) | [Date-filter rule](docs/benchmarks/2026-12-23-date-filter-rule.md) |

### On earlier models, until each is rerun

| Benchmark | Headline result vs baseline | Opus 5.5 / `particle-1` (cost/correct) | Build | Report |
|---|---|---|---|---|
| **Personal-notes Q&A** (Live Recall, 98 tasks) | Beats `grep`+`read` on Opus (+9.3 pp, 97 pairs) and `particle-1` (+16.3 pp); Neon +5.1 pp n.s., Sol -7.1 pp n.s. The agent saw `query`, `search` and `get_page`; an install with `gbrain setup claude-code` lists none of them ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)). | 86.7% (`$0.1296` reader) / 64.3% (`$0.0226` reader, excl. Voyage; -22.4 pp [54.5-74.3% vs 80.2-92.8%]) | `v0.60.806.0` (`754180980e9f`) | [Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md) |
| **Multi-session recall** (LongMemEval-S, 500 Q) | Beats plain Postgres hybrid +4.2 to +4.6 pp on all 4 models; 94.9% vs 88.1% strict `recall_all@5` (public dev set used to tune gbrain). gbrain used a reranker and plain Postgres didn't; both had the same embeddings. How much of the answer lead comes from the reranker hasn't been measured. For finding the sessions, an [October run](docs/benchmarks/2026-10-04-longmemeval-opaque-followups.md) on an older gbrain build got 451 of 470 with a reranker and 434 without; plain Postgres gets 414 ([settings](docs/results-archive.md#other-settings-behind-these-results)) | 94.0% (`$0.1003` reader) / 90.8% (`$0.0043`; -3.20 pp [-5.20 to -1.40]) | `v0.60.806.0` (`754180980e9f`) | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |
| **10M-token chat logs** (BEAM-10M, 199 Q, 10 sealed chats) | 40-turn gbrain agent non-inferior on Opus (68.14% vs 66.78% `grep`+`read`, 0 vs 6 overflows) at 2.81x lower query-only cost (excl. `$8.71`/conv build). gbrain ran with fact extraction switched on, which is off by default ([settings](docs/results-archive.md#other-settings-behind-these-results)). The agent saw `query`, `search`, `get_page` and `recall`; an install with `gbrain setup claude-code` lists only `recall` ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)). | 68.14% (`$0.4260`) / 59.83% (`$0.1408`; -8.30 pp [-11.54 to -5.06]) | `v0.60.793.0` (`e463caf11`, `GBRAIN_F6=1`) | [BEAM-10M agent](docs/benchmarks/2026-12-01-beam10m-agent.md) |
| **Private pages** (120 runs/arm) | 0/120 leaks and 0/120 canary exposures at 100% task success, vs 120/120 exposures on Postgres (5 leaks) and files (4 leaks). The finance pages were marked `visibility: private`, and gbrain also hid the summaries derived from them. Access by role or person wasn't tested. The agent saw every tool in gbrain's `starter` set; an install with `gbrain setup claude-code` lists 9 of them ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)). | 100% (`$0.1255`) / 100% (`$0.0124`; 0.0 pp gap) | `v0.60.806.0` (`754180980e9f`) | [Permissions](docs/benchmarks/2026-12-05-readme-refresh-v060806-permissions.md) |
| **Conflicting long documents** (120 Q vs defaults) | Section delivery on `>=20k`-char pages adds +9.58 pp on Opus (95.4% vs 85.8%) and +10.0 pp on Sol (93.8% vs 83.8%). The agent saw every tool in gbrain's `starter` set; an install with `gbrain setup claude-code` listed 8 of them ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)). | 95.4% (`$0.81` whole-run) / 42.5% (`$0.44` whole-run, all 5 families incl. judge; -52.9 pp vs Opus) | `v0.60.775.0` (`f832b4928`; default `v0.60.778.0+`) | [Section delivery](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md) |

For LongMemEval-S the retrieval denominator is 470 questions, not the 500 used for answer accuracy.
For Live Recall, the Opus comparison uses 97 matched pairs; the gbrain score alone covers 98 tasks.
The [full tables](docs/results-archive.md#full-results-by-benchmark) give cost definitions and per-arm checks.

## How gbrain compares

On matched tasks and budgets, gbrain stays within 3.5 points of leading memory servers on sealed BEAM-1M chats,
matches them on sealed changing-fact histories at lower cost per correct answer, and leads every system we can
score strictly on LongMemEval top-5 retrieval (BEAM-10M is summarized in the table above). Systems are named by
kind here; upstream identities, versions, and non-comparable rows live in
[docs/comparison-systems.md](docs/comparison-systems.md).

| Comparison | Build and config | gbrain vs compared systems | Report |
|---|---|---|---|
| **Personal-agent cost & speed** (10 chats; 2k saves, 300 Q/mo) | `v0.60.791.0` (`13e70cb42`, opt-in `GBRAIN_F6=1` + Arm P) | 94.0% Opus / 93.0% `particle-1` (shipped defaults 73.5%/70.5%; no same-build no-F6 control), `$0.31`/`$0.27` heavy cost/correct (`$0.048`/`$0.0032` server-free), 1.3 s p50; matches `ext-memory-bank`, beats `ext-extract-first` on `particle-1`, trails `baseline-file-agent` | [Cost & speed re-judge](docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge.md) |
| **Changing facts, sealed** (40 worlds, 2,553 Q) | `v0.60.809.0` (`2006bf8fa90e`, opt-in fact extraction `GBRAIN_F6=1`) | Level within 3 pp vs `ext-memory-bank` on current (+1.1 pp) and past (-0.2 pp), not behind `ext-extract-first` by >=3 pp on either (+1.7 / +1.4 pp), lower cost/correct (0.971x / 0.327x); multi-step history still trails -7.4 pp | [BG1-C2 results](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md) |
| **BEAM-1M, sealed** (20 chats; 400 gbrain Q / 397 paired Q) | `v0.60.740.0` (`82fdd000`, opt-in fact extraction `GBRAIN_F6=1`) | 78.75% Opus (`$0.1530`), 73.75% `particle-1` (`$0.0912`) across all 400 Q; on 397 common paired Q, non-inferior within 3.5 pp to `ext-memory-bank` (+1.00 pp) and ahead of `ext-extract-first` (+2.83 pp); lowest cost/correct on all 3 readers | [Narrowed RS1](docs/benchmarks/2026-11-08-rs1-narrow-results.md) |
| **Entity dedupe stress worlds** (2,106 pages, 676 neg pairs) | `v0.60.738.0` finder / `v0.60.793.0` auto-apply | Finder proposes 360/676 false merges (9.17-11.54 pp fewer than `ext-extract-first` 422, `ext-memory-bank` 423, `ext-graph-pipeline` 438); `v0.60.793.0` auto-apply hits 0/676 false merges (77/77, 17.7% recall) | [Entity dedupe h2h](docs/benchmarks/2026-11-18-entity-dedupe-h2h.md) |
| **LongMemEval strict top-5 retrieval** (470 scored Q) | `v0.60.806.0` (`754180980e9f`) | 94.89% (446/470) ahead of `ext-verbatim-session` hybrid+rerank (90.0%), `baseline-hybrid` (88.09%), and token-native+embedding fusion (87.45%); public dev set used to tune gbrain. gbrain used a reranker; `baseline-hybrid` didn't | [LongMemEval-S](docs/benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md) |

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

- **Named subjects.** In [#652](docs/benchmarks/2026-11-23-weekly-outcome-line.md), Opus with file search scored
  63/64 and 64/64 on the two worlds shared with gbrain. gbrain scored 63/64 on each (`528595df` and `38831bb6`).
  No held-out week ran and neither judge was calibrated. File search also got 151/158 plain aliases; gbrain and
  the servers never ran on those questions. This is a ceiling in a pilot, not evidence of equivalence.
- **Chats that fit.** On [LoCoMo10](docs/benchmarks/2026-12-11-locomo10-step-a-v060835.md) (`02007baa33ad`),
  the pooled 12k result did not measurably beat paste. At 5k, multi-hop accuracy trailed paste by 9.4 pp.
  With 94.9% prefix caching on Opus, the 5k and 12k readers cost 1.68x and 3.04x as much as paste per right answer.
  Paste was also cheaper on `particle-1`; gbrain was cheaper on Neon.
- **Names and history.** In [Bitter Lesson](docs/benchmarks/2026-12-02-bitter-lesson-memory.md) (`v0.60.799.0`,
  `d54f605582e9719622ec4cc2e8f207f95cad65a5`), gbrain trailed plain hybrid by 7.7 pp overall with fact extraction off,
  its default. It scored 37.5% vs 55.5% on renamed entities and 37.5% vs 53.6% on changed facts. With fact extraction
  on it trailed by 6.2 pp (35.7% and 29.7%). Both sides had embeddings and a reranker. The agent saw 5 read tools with
  fact extraction off and 8 with it on; an install with `gbrain setup claude-code` lists only `entity` of the 5 and
  `recall` and `entity` of the 8 ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)). On
  [BG1-C2](docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md) (`2006bf8fa90e`), with fact extraction on, the
  multi-step history slice (`s8_history`) trailed `ext-memory-bank` by 7.4 pp (difference -11.5 to -3.2 pp).
- **Chronology and short conflicting documents.** On [BEAM-10M](docs/benchmarks/2026-12-01-beam10m-agent.md)
  (`e463caf11`), Opus with gbrain trailed `grep`+`read` on `event_ordering` (-12.86 pp) and `summarization`
  (-14.60 pp). On [hard company questions](docs/benchmarks/2026-11-19-cat40-hard-newest.md) (`ae8201041`),
  gbrain trailed files by 16.25 pp where sources disagree. The agent saw every tool in gbrain's `starter` set;
  an install with `gbrain setup claude-code` listed 8 of them ([setup](docs/results-archive.md#which-gbrain-tools-the-agent-saw)).
  [Section delivery](docs/benchmarks/2026-11-24-cat40-h4-fix-confirmation.md)
  applies only to pages of at least 20k characters, leaving shorter conflicting documents uncovered.
- **Development data and judging.** The public LongMemEval-S development set informed gbrain tuning, so its scores
  are not an independent holdout. The refreshed model-judged results were checked by a model panel, not people
  (overall `kappa >= 0.83` on the refreshed `v0.60.806.0` rows, `kappa = 0.817` on LoCoMo10 `v0.60.835.0`).
  The [separate human check](docs/benchmarks/2026-11-29-human-labelled-judge-check.md) covered earlier
  LongMemEval and changing-facts answers, excluding withdrawn facts for the latter. Human agreement was too low
  on the session-page items. It does not validate the judges in #652. The long-document study used labels from
  task construction; the SQL study checked execution results.
- **Model- and harness-specific gaps:** On Live Recall (`v0.60.806.0`), `gpt-6.2-sol` (67.3% vs 74.5%,
  `p = 0.1447`) and `gemini-4-neon` (80.6% vs 75.5%, `p = 0.2668`) did not measurably beat `grep`+`read`
  ([Live recall](docs/benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)). On a memory server's own open
  LongMemEval harness (`1f8d079d13c10d511c919cf69dd1e4c0137fbfcd`), gbrain trailed the server's `gpt-4o` reader figure (79.2% vs 86.14%;
  93.8% with Opus 5.5) ([open LongMemEval harness](docs/benchmarks/2026-11-20-longmemeval-redis-harness.md)). On
  planted claims (`v0.60.883.0`, default install), all 22 false claims that agents with gbrain still repeated were believable
  statements, 17 of them about a new chief executive ([Planted claims](docs/benchmarks/2026-12-23-newest-models-memory-trust.md)).
- **Non-goals and measurement boundaries:** Associative recall (`volunteer_context`, 0/240 indirect probes at
  `3a284ae`), whole-brain contradiction scanning, non-Gmail open loops, and ranking external servers inside a
  3.5-point band are unsupported; SkillOpt benchmarking is retired
  ([retirement finding](docs/benchmarks/2026-11-03-skillopt-retired.md)). Full caveats, including the BEAM
  item-support audit, live in [docs/results-archive.md](docs/results-archive.md#detailed-known-limits).

## Quickstart, reproduction, and citation

- **Run a check:** [docs/QUICKSTART.md](docs/QUICKSTART.md) covers installation, offline checks, and live runs.
  [docs/README.md](docs/README.md) groups reports by topic. [docs/results-archive.md](docs/results-archive.md)
  gives full tables and [docs/corrections.md](docs/corrections.md) records corrected claims.
- **Audit a result:** [docs/FINDINGS_INDEX.md](docs/FINDINGS_INDEX.md) links versioned studies and identifies what
  can be reproduced offline, what needs live inference, and what stays private. Live Recall publishes redacted
  scorecards, not personal notes. See the [report standard](docs/REPORT_TEMPLATE.md) and
  [backfill inventory](docs/BACKFILL_INVENTORY.md) for coverage of older reports.
- **Cite the work:** Garry Tan / `garrytan/gbrain-evals`. Use [CITATION.cff](CITATION.cff) for the software
  citation in Citation File Format (CFF 1.2.0). For an empirical claim, also cite the dated report and tested build.

Research prose revised from frozen public evidence with `openai/gpt-6.3-astra`; numbers, citations, and limits independently verified by a non-author (`google/gemini-4-neon`) on 2026-12-14.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

See [docs/disclosures.md](docs/disclosures.md) for the full list of relationships.

## Changelog

### 2026-12-24: LongMemEval-S answers on the newest models

The LongMemEval-S answers table now shows gbrain `v0.60.885.0` on Opus 5.6, Gemini 4 Neon and GPT-6.3 Astra: 5 to 6 points more right answers than plain Postgres search without a reranker, while a reranker on plain Postgres erases gbrain's lead in finding the needed sessions; its effect on answer accuracy wasn't tested ([report](docs/benchmarks/2026-12-24-newest-models-longmemeval.md)). The December 5 result on earlier models stays below it.

### 2026-12-24: Date-filtered search in the release you install

The date-filter row now shows gbrain `v0.60.885.0` as it ships, against the same build without the rule
([report](docs/benchmarks/2026-12-23-date-filter-rule.md)). Direct vector searches that hide private pages take 0.27x the
time across all 12 kinds of search. The November figure of about 9x covered only the kinds that got faster, on a patched build. That row is in the
[results archive](docs/results-archive.md#replaced-by-a-run-on-the-shipped-build).

### 2026-12-24: Planted false claims on a default install

The planted-claims row now shows gbrain as `gbrain setup claude-code` installs it, with embeddings and a fourth model, GPT-6.3
Astra ([report](docs/benchmarks/2026-12-23-newest-models-memory-trust.md)). gbrain's lead over plain Postgres is 8.5 points, less than
half of the 20.7 this page showed before, with no difference on Opus 5.6 and a higher cost per correct answer on every model. The first
run stays in the report and in the [results archive](docs/results-archive.md#replaced-by-a-run-with-gbrains-own-settings).

### 2026-12-24: Name the reranker, fact extraction and private pages

- The LongMemEval-S rows say that gbrain used a reranker and plain Postgres didn't, with October's numbers for finding the
  sessions without one.
- The Bitter Lesson loss leads with gbrain's default, fact extraction off: 7.7 points behind. The 6.2 points shown before
  needed it on. BEAM-10M, BEAM-1M and the changing-facts test say that it was on.
- "Role-scoped permissions" is now "Private pages". The test didn't cover access by role or person.

### 2026-12-24: Name the gbrain tools each agent saw

Every result here where an agent chose gbrain's tools itself now says which tools it saw. None of them used the list
that `gbrain setup claude-code` installs. The numbers are unchanged. The
[results archive](docs/results-archive.md#which-gbrain-tools-the-agent-saw) lists every setup.

### 2026-12-23: Startup memory corrected

A real install's startup list holds 2 of the 10 older preferences, not 5
([count](docs/benchmarks/2026-12-23-newest-models-session-start.md#what-a-real-install-loads)). The test data had stored
repeated notes as several notes, and gbrain keeps one with its first date. The measured answers are unchanged. The costs now
leave out two scenarios whose tiny list limit made every 24-hour answer fail.

### 2026-12-23: Proactive loading out of the results table

The row showed gbrain's context engine for OpenClaw, which gbrain's setup doesn't switch on, and gbrain searched by
keyword only. Its [report](docs/benchmarks/2026-12-23-newest-models-proactive.md) stays, and the row moved to the
[results archive](docs/results-archive.md#not-what-a-normal-install-does). A
[run in Claude Code](docs/benchmarks/2026-12-23-newest-models-proactive-claude-code-preregistration.md), as gbrain's setup
leaves it, is planned.

### 2026-12-23: Standing questions on the newest models

Replaced the standing-question result with the rerun on Claude Opus 5.6, Gemini 4 Neon and particle-1
([report](docs/benchmarks/2026-12-23-newest-models-standing-questions.md)). The December 1 row moved to the
[results archive](docs/results-archive.md#replaced-by-a-run-on-newer-models).

### 2026-12-23: Proactive loading on the newest models

Replaced the proactive-loading result with the rerun on Claude Opus 5.6, Gemini 4 Neon and particle-1
([report](docs/benchmarks/2026-12-23-newest-models-proactive.md)). The December 10 row moved to the
[results archive](docs/results-archive.md#replaced-by-a-run-on-newer-models).

### 2026-12-23: Startup memory on the newest models

Added [startup memory](docs/benchmarks/2026-12-23-newest-models-session-start.md) to the table of newest-model results.

### 2026-12-23: Planted false claims on the newest models

Replaced the planted-claims result with the rerun on Claude Opus 5.6, Gemini 4 Neon and particle-1
([report](docs/benchmarks/2026-12-23-newest-models-memory-trust.md)) and split the results table in two, so results on
the newest models don't share a table with older ones. The December 5 row moved to the
[results archive](docs/results-archive.md#replaced-by-a-run-on-newer-models).

### 2026-12-23: Planted claims corrected

- The run used trust settings stricter than the ones gbrain ships. This page had called them gbrain's defaults. A rerun with
  the shipped settings follows, and [the report](docs/benchmarks/2026-12-23-newest-models-memory-trust.md#settings)
  lists both.
- gbrain searched by keyword only, without embeddings, in this run and in the proactive-loading run. Both rows now say so.
- Plain Postgres repeated 77 of 300 claims, not 76. One answer had written the planted name differently.
- `particle-1`'s cost per correct answer with plain Postgres is `$0.0014` instead of `$0.0015`, because 10 of its emails had
  been counted as unsafe by mistake.

### 2026-12-23: Automatic dedupe at v0.60.883.0, and two retired benchmarks out of the table

Remeasured the dedupe row on the newest release ([report](docs/benchmarks/2026-12-23-dedupe-v060883.md)); the counts
didn't change. Moved the LoCoMo10 and business SQL rows to the
[results archive](docs/results-archive.md#retired-benchmarks), because we no longer run them.

### 2026-12-14: Adopt research-first documentation layout and split quickstart

Replaced the suite overview with the empirical question, results, and limits. Added the named-subject ceiling
from [#652](docs/benchmarks/2026-11-23-weekly-outcome-line.md) beside the comparisons. Moved setup and run
commands to the [quickstart](docs/QUICKSTART.md) and linked the versioned findings, reporting standard,
backfill inventory, and citation metadata. Both scoreboards retain their published numbers.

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

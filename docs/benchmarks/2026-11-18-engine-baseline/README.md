# Engine baseline on cat13: PGLite and Postgres match exactly; the Rust engine imports now but cannot run vector search yet

- **We learned that PGLite and Postgres return the same top 5 on every probe, on two gbrain builds.** You should treat a change between these two engines as quality-neutral on this bench and pick by latency and operations: Postgres in Docker answered about 4.5 times faster at p50 here (45 ms against 204 ms at gbrain dbc85b2d).
- **We learned that the Rust engine now imports and embeds the corpus, but serves no vector search.** You should not compare it with the other engines until its `searchVector` member exists. Without it, hybrid search runs keyword-only and cat13 marks every Rust run invalid (548 of 548 probes lose the vector arm).

**On the cat13 conceptual-recall bench (548 probes, world-v1), gbrain returns the same top 5 on PGLite and on Postgres for every probe in every run: nDCG@5 55.7%, P@5 27.4%, R@5 79.5%, MRR@5 67.5%. Postgres in Docker answers about 4.7 times faster at p50 (43 ms against 201 ms). On the first build (gbrain 6ad51d6b) the Rust store engine refused the first embedded import; on the second (dbc85b2d) it imports but has no vector search, so it still has no valid quality or latency number.**

This is the first baseline that runs one gbrain build on three storage engines with the same corpus, probes, gold, vectors and machine. It is a descriptive baseline, not a claim that one engine is better.

## Week of Dec 7 (nights 17 to 23, 2026-12-05 to 2026-12-11)

**Observed.** cat13 did not move. On every measured night, the Rust diagnostic arm, PGLite and Postgres returned the same four numbers as the first-build baseline (gbrain 6ad51d6b). No ordered top-5 list changed (0 of 548 on every run), and the gate tied Rust with each SQL engine on all 548 probes with a lower bound of 0. Night 19 (2026-12-07) did not run cat13, so it is not in the table. Nights 17 and 18 also appear in the week of Nov 30; they are repeated here so the week reads on its own.

The corpus is 240 pages and 548 probes. "Rust diag" is the Rust engine built from the rust-engine/main branch. It is a diagnostic row, not an official Rust result: the Rust engine on gbrain master cannot run cat13 yet (see below).

| Night (date) | Runs per engine | Rust diag nDCG@5 / P@5 / R@5 / MRR@5 | PGLite nDCG@5 / P@5 / R@5 / MRR@5 | Postgres nDCG@5 / P@5 / R@5 / MRR@5 | Top-5 lists changed against 6ad51d6b | Gate (ties, lower bound) |
|---|---|---|---|---|---|---|
| 17 (12-05) | 1 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |
| 18 (12-06) | 1 (Postgres 2) | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |
| 20 (12-08) | 3 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |
| 21 (12-09) | 3 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |
| 22 (12-10) | 3 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |
| 23 (12-11) | 3 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 55.67 / 27.41 / 79.49 / 67.54 | 0 / 548 | 548/548, 0 |

All values are percentages. nDCG@5 and P@5 (graded) are the per-probe values that cat13 stores in its report (`ndcg5`, `p5_graded`). R@5 and MRR@5 are not report fields: they are computed from each probe's saved top 5 and graded gold with the definitions in [Metrics](#metrics), the same as [harness/summarize.py](harness/summarize.py). Every run of a night gave the same values, so one cell stands for all of them. The gate is the one from the week of Nov 30 (`clusteredPairedDelta`, cluster = query, 10,000 resamples, seed 20261117, pass at a lower 95% bound of -0.018 or more). As before, these numbers come from the nightly reports and their receipts are not committed in this folder.

Builds per night (full SHAs):

| Night | gbrain master | rust-engine/main (Rust diag) | gbrain-evals main |
|---|---|---|---|
| 17 | c880fe22b1d0d6b47925e1b9695d1d14b746bd6f | 6c3983265bbbfdfb6d05a411e030c2c6667ebc01 | 2dfd01add371cb95543154d7e87ee4fed392b57e |
| 18 | af096d47f4e93cebd622a8d2aca139ccc058caca | d840700ca271bf4e9b56fedba98a78f9f70e1520 | bb66c4c24256c6854beba0aeb6dc149a083fdae1 |
| 20 | 4bdb34ab66be105ab189eb5a9f1a45fb80d1155a | af5f964b4bea5d2c09d42f42a82a33954c1b222a | a2c1ac826d045f2e6f761b13e6321e9634c9e050 |
| 21 | 427f5b2504e7c12a0ff6f9db759f4d315a5ad960 | 31dafce26a6cf95d8b9239a748a4034e82b1e449 | 7deaba3d0a38b5b95310517756fcfe1de40af7cc |
| 22 | 82880f1051eee67e32ac2e24ea263acbba61028f | 31dafce26a6cf95d8b9239a748a4034e82b1e449 | 7fefe7954040eaddd8157f5981ceb0ab290d411e |
| 23 | 38f21251904deda2fa9d2cabb4642a1eaad5ad8d | 31dafce26a6cf95d8b9239a748a4034e82b1e449 | 2696a3a644e308c88037b9c2b1d716a52a0fe413 |

**Why there is still no official Rust row.** The Rust engine on gbrain master stops before it scores a probe, in two places. The cat13 Rust arm exits at setup with `EvalEngineEmbeddingMismatch`: the brain does not record its embedding width, so the run cannot show that the brain accepts its 1536-dimension vectors and stops before it writes any. A plain `gbrain import` on that engine refuses at `replaceDerivedAliases`, which needs the pages capability.

**Rust parity on gbrain master.** The engine-parity suite runs each check on PGLite, Postgres and Rust. Each Rust check either matches the SQL engines (equal), refuses with a typed error that names the missing capability (refused), or gives a different answer (wrong). Refusals are gaps the Rust engine reports honestly; a wrong answer would be a real defect.

| gbrain master build | Equal | Refused | Wrong |
|---|---|---|---|
| dfb7117222d8e4fd86a1e47c0a6159e3587fa143 | 824 | 186 | 0 |
| 2531bb3227a8228701f9a8b041fc4d824732cb0f | 893 | 186 | 0 |
| dc7d00abb86fd1bc3ec662dd8f329117721feddb | 931 | 189 | 0 |
| 82880f1051eee67e32ac2e24ea263acbba61028f (night 22) | 931 | 189 | 0 |
| 38f21251904deda2fa9d2cabb4642a1eaad5ad8d (night 23) | 1019 | 191 | 0 |

The count of matching checks grew by 195 over the week, and no check gave a wrong answer.

**10,000-page slice.** Rust diag scored nDCG@5 55.1% and stayed the same from run to run. PGLite and Postgres use an approximate vector index (HNSW) at this size, so their 10k numbers change between runs on the same build: Postgres ranged from 29.4% to 47.2% nDCG@5 over 6 runs. Those two rows are report-only and are not used to call a change.

**Harness and method changes this week:**

- The approved minimum scores for the Rust engine gates (E1 to E3) landed on main ([PR 774](https://github.com/garrytan/gbrain-evals/pull/774), a3873eafcb019eea32c03f8572f0bae0a5a1a620). They move no cat13 number; they set the floor a future official Rust row must clear.
- Draft: five free checks that fail if recent gbrain fixes for duplicates, document import, attendee links, mention links and fact dedup come back ([PR 798](https://github.com/garrytan/gbrain-evals/pull/798), head 9105ddc6622ef86ffa18a1032e6bf11aded8f9c1, which includes [PR 792](https://github.com/garrytan/gbrain-evals/pull/792)).
- Draft: a judge run stops when the provider reports that a different model answered ([PR 765](https://github.com/garrytan/gbrain-evals/pull/765)).
- New nightly probes, all free and outside the cat13 numbers: a forget and embedding check for gbrain [PR 11419](https://github.com/garrytan/gbrain/pull/11419) (a forgotten claim must leave the embedding queue and must not be sent or recalled); a fingerprint check under different Postgres locales and over the Postgres-to-Rust copy path; a fact that is withdrawn and then purged; Cat 22 with an empty source list; and timeline dates across time zones.
- Setup: Postgres runs with `max_parallel_maintenance_workers=0` and 1 GB of shared memory, and each parity batch gets its own Postgres server. The goal is that a failure from the test machine does not read as a gbrain failure.

## Week of Nov 30 (2026-11-30 to 2026-12-06)

**Observed.** On every nightly cat13 run this week, PGLite, Postgres and the Rust engine returned the same quality numbers as the first-build baseline (gbrain 6ad51d6b). No ordered top-5 list changed (0 of 548), and Rust and each SQL engine tied on all 548 probes. The Rust diagnostic gate passed each night. Night 18 (2026-12-06) is the newest night; there are no later nights yet.

| Night (date) | Engine and build | nDCG@5 | P@5 (graded) | R@5 | MRR@5 | Top-5 lists changed against 6ad51d6b | Rust diagnostic gate |
|---|---|---|---|---|---|---|---|
| 12 (11-30) | PGLite, Postgres at tag v0.60.789.0; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 13 (12-01) | PGLite, Postgres at tag v0.60.792.0; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 14 (12-02) | PGLite, Postgres at tag v0.60.795.0; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 15 (12-03) | PGLite, Postgres at tag v0.60.799.0; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 16 (12-04) | PGLite, Postgres at tag v0.60.802.0; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 17 (12-05) | PGLite, Postgres at master; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |
| 18 (12-06) | PGLite, Postgres at master; Rust at rust-engine/main | 55.67% / 55.67% / 55.67% | 27.41% / 27.41% / 27.41% | 79.49% / 79.49% / 79.49% | 67.54% / 67.54% / 67.54% | 0 / 548 | passed |

Each metric cell reads PGLite / Postgres / Rust. Nights 12 to 16 ran three scored rounds per engine; nights 17 and 18 ran one. On nights 14 to 16, an extra PGLite and Postgres run at master also scored nDCG@5 55.67%. The gate compares Rust with Postgres and with PGLite per metric (`clusteredPairedDelta`, cluster = query, 10,000 resamples, seed 20261117) and passes when the lower 95% bound is at least -0.018; every night it was 0. As in the week of Nov 23, these numbers come from the nightly reports and their receipts are not committed in this folder.

Builds per night (full SHAs). "Tag" is the newest gbrain release tag that night, "evals" is gbrain-evals main.

| Night | gbrain tag | gbrain master | rust-engine/main | gbrain-evals main |
|---|---|---|---|---|
| 12 | v0.60.789.0 c7a94f6e2e2f6188f1ff5a06c1a18f6ccdbffb26 | 6dd8ae096c663a9495bd819e6c42266a00fe5420 | eb08e1449ef307e779cf1bcc83fe236f98e44ce7 | b5667fce101cef8244667388c331067ba27dd5ac |
| 13 | v0.60.792.0 0bb8750487f81e286605e33eaf71293aea10910f | 605ed568c76f4ed7069fdcfd5178e87d58f5639c | 41f515bcc39aa3a1de04d3ea6923f3ae982f17e6 | 021c26e690ff112984a09d67e797cab628cf73bd |
| 14 | v0.60.795.0 28d7087da1bf9f4095bb1bb7ccdb8adf894b3683 | 55c57308a195c27fa2c42341c1438b961c30c828 | 4e3c545cab45b4abfad933be564df3c1a24bf631 | fa6dcfac05b88e4be397a950499ead0447b80e14 |
| 15 | v0.60.799.0 d54f605582e9719622ec4cc2e8f207f95cad65a5 | d3c847cb859bceb668ba5c7e382a4a0f7f374ec0 | e1fc4ed1303b05bb825d56fd11122eb19f4ca5f0 | eca3879a13874a32f77c0960962f58628272acce |
| 16 | v0.60.802.0 91f9b57fe342edbf31da52159c376adc12bc030c | b2df9db38ce5a15baa392939d5a0677632c43dc1 | 7a0a6590c93bf85072f29e2e9b1c8d9d49f627ee | df1097903653a70548fc3b8dad67766e855fc4d4 |
| 17 | v0.60.807.0 deb2571b0a55e39a657da73c90bb92e1af15aafd | c880fe22b1d0d6b47925e1b9695d1d14b746bd6f | 6c3983265bbbfdfb6d05a411e030c2c6667ebc01 | 2dfd01add371cb95543154d7e87ee4fed392b57e |
| 18 | v0.60.811.0 adec006d54fedadf0fa35aa2b0af218b290fb3cb | af096d47f4e93cebd622a8d2aca139ccc058caca | d840700ca271bf4e9b56fedba98a78f9f70e1520 | bb66c4c24256c6854beba0aeb6dc149a083fdae1 |

The Rust engine on the release addon (tag and master builds) still has no cat13 number: it refuses the run at setup every night, so it is not in the table.

**Two sources and `sources add`.** A small brain gets a second source with `gbrain sources add`, imports into it, then reads, searches and queries across both sources and within each one (11 steps). On night 16 all 11 steps passed on PGLite, on Postgres and on the Rust trunk (rust-engine/main 7a0a6590c9). From night 17 the same check adds 5 steps that try a duplicate source id and a duplicate display name. Night 18's "12 of 16" on every engine is that larger set, not a drop: the original 11 steps still pass on all three engines, the duplicate-id and second duplicate-name steps are refusals the check expects, and the last step confirms the original source still reads. The one engine difference: a reused source id gives `internal_error` on Rust and `source_id_taken` on PGLite and Postgres. On the release Rust addon, `sources add` is still refused, so none of these steps run there.

**Harness and method changes this week.** Each item is a draft pull request unless it says otherwise:

- Rust swap checks: one check writes exact JSON numbers (`1.50`, a 20-digit integer) and fails when a Rust store seeded from Postgres counts different export bytes or misses purge hits, and another fails when a lost shadow-ledger write leaves swap readiness clean. These are pass/fail checks, so they move no cat13 number; they catch Rust results that would differ from Postgres in exports and purges ([PR 727](https://github.com/garrytan/gbrain-evals/pull/727)).
- Large-brain restamp edge check: seeds 200,000 pages and fails when the embedding restamp cannot finish under a 60 ms statement timeout on Postgres. It fails before gbrain PR 10838 and passes after it. It matters for the numbers because unstamped pages keep reading as an old model's vectors, which would skew vector-search scores on large Postgres brains ([PR 728](https://github.com/garrytan/gbrain-evals/pull/728)).
- Member-read privacy edge check: a member reading a rewritten page must not see private fact rows or takes. Token and stdio reads hide them; the owner's `gbrain get <slug> --as <member>` preview shows them on every engine, so the check fails there. No data reaches the member. It moves no retrieval number; it keeps privacy results separate from quality results ([PR 732](https://github.com/garrytan/gbrain-evals/pull/732)).
- gbrain nightly pre-gate (gbrain [PR 10954](https://github.com/garrytan/gbrain/pull/10954), merged 2026-12-04): each night gbrain master builds a fresh `gbrain init` brain on PGLite, Postgres and Rust and runs, per engine, an import smoke test with get, search and list, the 32-check memory-verb suite over the CLI and over MCP, and 48 LongMemEval-S questions through keyword, vector and hybrid search. It fails when the Rust addon is missing or the Rust brain cannot import, read back and answer a question. Rust on master cannot import yet, so this check is expected to stay red until it can. Our nightly runs a copy of it beside cat13.

## Week of Nov 23 (2026-11-23 to 2026-11-29)

**Observed.** On the nightly cat13 runs, all three engines returned the same quality numbers as the first-build baseline (gbrain 6ad51d6b) every night in the table below. No ordered top-5 list changed (0 of 548). The Rust diagnostic gate passed each night.

| Night | Engines | nDCG@5 | P@5 (graded) | R@5 | MRR@5 | Top-5 lists changed against 6ad51d6b | Rust diagnostic gate |
|---|---|---|---|---|---|---|---|
| 5 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |
| 6 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |
| 7 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |
| 9 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |
| 10 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |
| 11 | PGLite, Postgres, Rust | 55.67% | 27.41% | 79.49% | 67.54% | 0 / 548 | passed |

Nights 8 and earlier than 5 are not in this table. These numbers come from the nightly reports; their receipts are not committed in this folder, so this table has no raw rows here. The values equal the first-build rows above (55.7 / 27.4 / 79.5 / 67.5, rounded), at two decimals.

**Harness and method changes this week.** Each item is a draft pull request unless it says otherwise:

- Engine-aware behavior checks: the free behavior checks run on PGLite, Postgres and the Rust engine, not only PGLite. An engine refusal is reported as `engine_not_supported_by_runner`, apart from real failures ([PR 583](https://github.com/garrytan/gbrain-evals/pull/583)).
- Filtered-search slice: measures whether filtered search returns the right pages on all three engines ([PR 605](https://github.com/garrytan/gbrain-evals/pull/605)).
- Cat 9 and Cat 24 fixes: the checks report what gbrain does today, and a refused setup is not a failure ([PR 656](https://github.com/garrytan/gbrain-evals/pull/656)).
- Rust coverage scenarios: 47 free Cat 9 checks for private deletions, derived-page privacy, reader rewrites, the swap refusal, links to missing pages and unfederate, on every engine ([PR 657](https://github.com/garrytan/gbrain-evals/pull/657)).
- Multi-writer suite: several writers on one brain, on all three engines ([PR 658](https://github.com/garrytan/gbrain-evals/pull/658), head cba07f2275). Check c7 (owner-only) scores not supported. Check c8 covers a crash after a confirmed save.
- Release Rust addon install path: gbrain releases now ship the Rust engine addon, and `gbrain engine install rust` installs it (gbrain [PR 10213](https://github.com/garrytan/gbrain/pull/10213), merged). The nightly runs check the addon's sha256 against the release manifest.
- 10k fixed-index method: the 10k-page runs build the index once, with `REINDEX` and `max_parallel_maintenance_workers=0`.
- Lean single-run nights: each night runs one scored run per engine. A change seen on one night is rerun before it is called a regression.

## Second build: gbrain dbc85b2d (Rust import fix)

gbrain `rust-engine/lane6-import-embedding-column` at dbc85b2d19111666a4f26b8f1052d86741a622e4 (0.60.737.0) lets the Rust engine's `upsertChunks` accept the `embeddingColumn` option. We rebuilt the addon at that commit and ran, serially and interleaved: rust r1, PGLite control, rust r2, Postgres control, rust r3. Every run used the same corpus, probes, gold, cache, search pins and machine as the first build, plus `--warm-passes 1` (after the scored pass, the same 548 probes run again on the same brain, timed but not scored). All 1576 embedding lookups per run hit the shared cache (1028 as before, plus 548 for the repeat pass), with zero misses and zero paid requests, so every run searched byte-identical vectors.

**The one-page repro now imports on all three engines.** PGLite, Postgres and Rust each report `imported`, 1 chunk, 1 embedded ([head-dbc85b2d/repro-output.log](head-dbc85b2d/repro-output.log)).

| Engine at dbc85b2d | Runs | nDCG@5 | P@5 (graded) | R@5 | MRR@5 | cold p50 / p95 ms | warm p50 / p95 ms |
|---|---|---|---|---|---|---|---|
| PGLite (control) | 1 | 55.7% | 27.4% | 79.5% | 67.5% | 204 / 224 | 203 / 221 |
| Postgres (control) | 1 | 55.7% | 27.4% | 79.5% | 67.5% | 45 / 53 | 44 / 54 |
| Rust store engine | 0 of 3 valid | invalid | invalid | invalid | invalid | invalid | invalid |

Cold is the scored first pass on a freshly imported brain; warm is the repeat pass on the same brain. One control run per engine has no spread to report.

**Observed.**

- **The controls did not move.** At dbc85b2d, PGLite and Postgres each returned the same ordered top 5 as the first build's PGLite run on all 548 probes ([head-dbc85b2d/top5-controls.json](head-dbc85b2d/top5-controls.json)), so the quality rows of both builds agree. Latency is within a few ms of the first build's band (PGLite p50 204 against 200 to 202; Postgres 45 against 41 to 47). We still keep the rows per build and do not pool runs across builds.
- **Rust stops at vector search.** In every Rust run each query logged `This brain's engine does not support searchVector yet (it needs the vector_search capability)`. Hybrid search salvaged the keyword arm, and cat13 recorded `SEARCH INCOMPLETE: 548 query execution/observation failures` and exited 3 (`run_status: error`). In gbrain at dbc85b2d, `src/core/rust-engine/store-members/vectors.ts` exports no members, so `searchVector` refuses with `engine_capability_missing`.
- **Rust is deterministic on its keyword-only path.** The three Rust runs returned identical top 5 lists on all 548 probes.
- **Diagnostic only, not comparable.** The keyword-only Rust rankings differ from the PGLite control's ordered top 5 on 548 of 548 probes (the top-5 set differs on 546). The scores are lower on 300 probes, higher on 82 and the same on 166. Diagnostic means over the three runs: nDCG@5 41.7%, R@5 65.3%, MRR@5 52.1%, cold p50 22 to 23 ms and p95 28 to 30 ms, warm p50 22 to 23 ms and p95 28 to 29 ms. Examples (target concept, then the top 3 of each):
  - `c13-00105` (synonym-fuzzy), target `concepts/developer-relations`: PGLite ranks it first; Rust returns a person page, a company page and an unrelated concept.
  - `c13-00108` (synonym), the same target: PGLite first; Rust misses it in the top 3.
  - `c13-00400` (body-fuzzy), target `concepts/revenue-durability`: PGLite misses it; Rust ranks it first.
  These numbers measure a keyword-only search against hybrid search. They are not a Rust engine result and not a quality or speed claim. Every probe row is in [head-dbc85b2d/per-query-invalid-runs.jsonl.gz](head-dbc85b2d/per-query-invalid-runs.jsonl.gz) and [head-dbc85b2d/top5-rust-diagnostic.json.gz](head-dbc85b2d/top5-rust-diagnostic.json.gz).

**Hypotheses (not tested).**

- Once `searchVector` serves the default `embedding` column, Rust would run the same hybrid path as the other engines and this bench could score it.
- Most of the keyword-only gap comes from the missing vector arm, since the losses cluster in the synonym templates, where the probe shares few words with the target. We did not run a keyword-only PGLite control, so this bench cannot yet say whether Rust's keyword arm itself matches PGLite's.

## Results (first build, gbrain 6ad51d6b)

| Engine | Scored runs | nDCG@5 | P@5 (graded) | R@5 | MRR@5 | p50 query ms | p95 query ms |
|---|---|---|---|---|---|---|---|
| PGLite (in-process, in memory) | 3 | 55.7% [55.7 to 55.7, sd 0.0] | 27.4% [27.4 to 27.4, sd 0.0] | 79.5% [79.5 to 79.5, sd 0.0] | 67.5% [67.5 to 67.5, sd 0.0] | 201 [200 to 202, sd 1] | 220 [219 to 220, sd 1] |
| Postgres 18.6 + pgvector 0.8.7 (Docker, same VM) | 3 | 55.7% [55.7 to 55.7, sd 0.0] | 27.4% [27.4 to 27.4, sd 0.0] | 79.5% [79.5 to 79.5, sd 0.0] | 67.5% [67.5 to 67.5, sd 0.0] | 43 [41 to 47, sd 3] | 56 [55 to 57, sd 1] |
| Rust store engine | 0 of 3 | blocked | blocked | blocked | blocked | blocked | blocked |

Cells are mean [min to max, sample sd] across the scored runs. Raw numbers: [summary.json](summary.json), [table.md](table.md).

**Query size.** The storage engines make no paid calls. All paid work is embedding, and it is the same for every engine: the warm-up run embedded the corpus chunks once (ingest, a one-time step per corpus) and the 548 probe texts. We size a query in tokens counted with tiktoken's `cl100k_base` encoding, the tokenizer of text-embedding-3-large, not by characters divided by 4. The 548 probes average 6.72 tokens each. The six scored runs read every vector, corpus and probe, from the shared cache and made zero paid requests.

## What we observed

- **Identical rankings.** For all 548 probes, the top 5 page ids were identical across all six scored runs (3 PGLite, 3 Postgres). Zero search failures, zero degraded searches (`vector_enabled` true on every call). The run-to-run spread of every quality metric is zero.
- **Latency.** Postgres p50 43 ms, PGLite p50 201 ms. The spread between runs is small (sd 1 to 3 ms). Wall time for a whole run: PGLite about 120 s, Postgres about 33 s.
- **Rust.** All three runs stopped at ingest with `OperationError: This brain's engine does not support upsertChunks (option embeddingColumn) yet (it needs the chunks capability), so nothing ran.` (exit 3). See [rust/](rust/).

## Why the Rust engine was blocked on the first build (observed)

gbrain's own import path (`src/core/import-file.ts`) passes an `embeddingColumn` option to `upsertChunks` on every import that embeds chunks. The Rust engine's `upsertChunks` member accepts only `sourceId`, `expectedRevision`, `sealChunkerVersion`, `pageId` and `deferSeal`, so it refuses the call, even when the column is the default `embedding`. A minimal repro ([harness/rust-embed-import.repro.ts](harness/rust-embed-import.repro.ts)) imports one page with stub vectors on each engine from the same build: PGLite and Postgres import and embed the page; Rust refuses with `engine_capability_missing`. The refusal comes from the product, not from this harness, so this bench cannot measure Rust until gbrain lets the Rust `upsertChunks` take that option.

A keyword-only run on Rust does work (import with `noEmbed`, then hybrid search with no vectors), but that is a different search path from the PGLite and Postgres arms. We did not run it as a substitute, because it would not be a fair comparison.

## Hypotheses (not tested here)

- The Rust member could accept `embeddingColumn` when the column is the default `embedding`. That would unblock this bench. (The second build did this: the import now works, and the next block is vector search.)
- The PGLite gap is likely the cost of single-threaded WASM Postgres against a native server on 8 vCPUs, not network or tuning. We did not profile it.
- Both engines run the same SQL and pgvector code paths. On a 240-page corpus the candidate sets are small, so approximate-index effects did not change any ranking. A larger corpus could separate them.

## Method

These rules apply to every run in this folder and to later runs of this baseline.

- **Cold and warm passes.** `--warm-passes 1` gives two passes over the same 548 probes on the same brain, in the same process. The cold pass is the first query pass after import, and it is the only scored pass. The warm pass repeats every probe, is timed and is not scored. We report cold p50/p95 and warm p50/p95 separately and never pool them. The OS page cache is not dropped between passes, so "cold" means the first pass after import, not a cold disk.
- **Postgres locale.** Text ordering in Postgres depends on the database's collation, so a locale change can move ties in a ranked list. We record the locale from the `pg_database` catalog, because PostgreSQL 16 and later removed `SHOW lc_collate`:

  ```sql
  SELECT datname, datcollate, datctype, datlocprovider, pg_encoding_to_char(encoding) FROM pg_database;
  ```

  Runs from 2026-11-20 record `en_US.UTF-8` for both `datcollate` and `datctype`, the libc provider (`datlocprovider = c`) and `UTF8` encoding. The two builds reported above (6ad51d6b and dbc85b2d) did not record the locale, so a Postgres difference between those runs and later ones may come partly from the locale.
- **Query size.** Token counts use tiktoken `cl100k_base` (mean 6.72 tokens per probe), as above.
- **Degraded warm searches.** A warm repeat can come back degraded (for example, with its vector arm off), and its latency then measures a different search path. [PR 547](https://github.com/garrytan/gbrain-evals/pull/547) adds a per-search degraded flag and reason to the warm pass and a `warm_excluded_degraded` count, so those repeats can be left out of warm latency. At our last read (2026-11-20), PR 547 was not merged into main, so receipts from main do not carry these fields yet.
- **Excluded repeats are shown (GBEV-3).** Any published warm p95 shows, beside it, how many degraded repeats were excluded and their reasons, including when the count is 0.
- **Rust engine results.** Rust numbers stay out of the results tables on main until a named gbrain release can select the Rust engine. That is expected through `engine: "rust"` in the config and `gbrain init`, from 2026-11-21. Until then, a Rust run from a branch build is a diagnostic: it can show whether the engine works, not a result to compare.

## What is comparable and what is not

Comparable: one gbrain build, one machine, one corpus, the same 548 probes and graded gold, byte-identical vectors from one cache, the same search pins (balanced mode, reranker off, autocut off, expansion off), serial runs with nothing else running, interleaved PGLite and Postgres order.

Not comparable or limited:

- **Environment.** Postgres runs natively in a Docker container and is reached over local TCP; PGLite runs inside the bench process as WASM. The latency gap measures this whole setup, not the storage engines alone.
- **Build.** The gbrain code under test is `rust-cli-members` at 6ad51d6b90dd for the first build and `rust-engine/lane6-import-embedding-column` at dbc85b2d1911 for the second, neither on master and neither the `package.json` pin (6ce7195b44a0, which has no Rust engine). Receipts record each. Rows are reported per build, never pooled.
- **Warm pass.** `--warm-passes` repeats the probes on the same brain in the same process. "Cold" means the first query pass after import, not a cold OS page cache; the store was never evicted from memory. See [Method](#method).
- **Small, synthetic corpus.** 240 pages of world-v1. Zero variance here comes from a deterministic pipeline and cached vectors, not from a large sample. It says nothing about engine behavior at 100k pages.
- **Latency resolution.** Per-query times use `Date.now()` (1 ms) and include the cached query-embedding lookup, which is the same for every engine.
- **Preregistration.** The prediction and stop rule ([PREREGISTRATION.md](PREREGISTRATION.md)) were written before any paid run, but kept locally, not committed to origin first, so this is not an attested preregistration under `eval/runner/prereg.ts` and is not listed in `preregistrations.json`. One prediction failed: we predicted Docker Postgres would be slower than PGLite; it was faster.
- **Verdict field.** Receipts say `verdict: partial` because only the gbrain arm ran (`--adapter gbrain`), not the full standard cat13 run.

## Reproduce

1. Check out this branch; link the gbrain build under test as `node_modules/gbrain` (`rust-cli-members` at 6ad51d6b90dd) and build its addon (`rust/target/addon/gbrain_engine.linux-x64-glibc.node`).
2. Start Postgres, with its port published on the loopback interface only and the locale pinned: `docker run -d --name bench-pg -p <loopback>:55432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust -e LANG=en_US.utf8 -e POSTGRES_INITDB_ARGS="--locale=en_US.UTF-8 --encoding=UTF8" pgvector/pgvector@sha256:c29f30688a9ad961691bdf0ec1650717cc132a5814619d80f80463d6e4c42e47 -c max_connections=200 -c shared_buffers=512MB`. Record the locale with the `pg_database` query in [Method](#method). The two builds above started the container without the locale flags and did not record the locale.
3. Create a budget ledger: `bun eval/runner/budget-ledger.ts init --budget-ledger /var/tmp/bench-ledger.sqlite --program-cap-usd <your cap> --reason "engine baseline"`.
4. With `OPENAI_API_KEY` set, run one warm-up and then the scored runs, serially:

```bash
A="--reranker off --autocut off --embed-cache /var/tmp/bench-embed-cache.sqlite --budget-usd <per-run budget> --estimate-usd <estimate> --budget-ledger /var/tmp/bench-ledger.sqlite"
H=docs/benchmarks/2026-11-18-engine-baseline/harness
$H/run-one.sh pglite warmup-pglite out/runs $A
for i in 1 2 3; do $H/run-one.sh rust rust-r$i out/runs $A; done
for i in 1 2 3; do for e in pglite postgres; do $H/run-one.sh $e $e-r$i out/runs $A; done; done
python3 $H/summarize.py out/runs out/summary
```

For the second build, link gbrain dbc85b2d, rebuild the addon (`bun run rust:build` in the gbrain checkout), and add `--warm-passes 1` to `A`:

```bash
for s in rust:rust-r1 pglite:pglite-ctl rust:rust-r2 postgres:postgres-ctl rust:rust-r3; do $H/run-one.sh ${s%%:*} ${s#*:} out/dbc $A; done
python3 $H/summarize.py out/dbc out/dbc-summary
python3 $H/compare-top5.py out/dbc-summary/top5-rust-diagnostic.json pglite-ctl=out/dbc-summary/per-query.jsonl:pglite-0 \
  rust-r1=out/dbc-summary/per-query-invalid-runs.jsonl:rust-1
```

The five runs took about 7 minutes in all (PGLite about 4 minutes with the repeat pass, Postgres 1, each Rust run under 1).

`run-one.sh` finds the repo from its own location, sets `GBRAIN_EVAL_ENGINE`, an empty `GBRAIN_HOME` and the addon path (default: the addon inside the linked `node_modules/gbrain`; override with `GBRAIN_RUST_ENGINE_ADDON`), then copies the receipt out of the Git-ignored `eval/reports/`. Override the Postgres URL with `BENCH_PG_URL`. The runs above used the same script with sandbox paths as defaults. The warm-up takes about 7 minutes; each scored run takes 0.5 to 2 minutes.

## Metrics

- nDCG@5 and P@5 (graded) are the values cat13 stores per probe (graded gold: target concept 3, co-occurrence peer 1; P@5 counts grade 1 or more).
- R@5: share of the probe's grade-3 targets in the top 5. MRR@5: 1 / rank of the first grade-3 target in the top 5, else 0. Both are computed by [harness/summarize.py](harness/summarize.py) from the saved rows.
- p50 and p95: nearest-rank percentiles of the per-probe `latency_ms` (the adapter's `query()` call), per run. Cold and warm passes are reported apart; a warm p95 carries its count of excluded degraded repeats (see [Method](#method)).
- Query tokens: tiktoken `cl100k_base` count of each probe text.

## Files

- [summary.json](summary.json), [table.md](table.md): per-run and per-engine numbers.
- [per-query.jsonl.gz](per-query.jsonl.gz): one row per probe per scored run (top 5, graded gold, metrics, latency, search failures).
- [receipts/](receipts/): full cat13 receipts (gzip) and logs for the warm-up and the six scored runs, including every search observation.
- [rust/](rust/): logs and receipts of the three refused Rust runs.
- [environment.json](environment.json): commits, addon hashes, Postgres image digest, machine, run order for both builds.
- [head-dbc85b2d/](head-dbc85b2d/): the second build: repro output, receipts and logs of the five runs, [summary.json](head-dbc85b2d/summary.json), [table.md](head-dbc85b2d/table.md), the control rows (`per-query.jsonl.gz`), the invalid Rust rows and the top-5 comparisons.
- [harness/](harness/): the run script, the summarizer, [compare-top5.py](harness/compare-top5.py) and the Rust repro.
- Harness: the engine arm (`eval/runner/adapters/gbrain-inline.ts`, `eval/runner/cat13-conceptual.ts`, `eval/runner/eval-engine.ts`) is on main through [PR 523](https://github.com/garrytan/gbrain-evals/pull/523).

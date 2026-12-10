# README.md changelog archive (2026-11-15 to 2026-12-08)

Historical changelog entries moved from root [README.md](../README.md). Current entries live at the bottom of [README.md](../README.md#changelog); earlier entries (2026-04-21 to 2026-11-10) live in [CHANGELOG.md](../CHANGELOG.md).

## Changelog

### 2026-12-08: How gbrain compares adds BG1-C2 changing-facts confirmation results (gbrain v0.60.809.0)

"How gbrain compares" and "Where gbrain still loses" now lead the "Facts that change" comparison with the
[BG1-C2 changing-facts confirmation results](benchmarks/2026-12-06-bg1-c2-v060809-results.md) for `gbrain v0.60.809.0`
on 40 newly minted sealed worlds across four readers (`claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, `gemini-4-neon`):
Row 6 (none ahead, none behind: level within 3 points vs `ext-memory-bank` on current and past, not behind
`ext-extract-first` by 3 points or more on either, eliminating BG1's and BG1-C's past-question losses) with lower
aggregate cost per correct answer than both servers (point ratios 0.971x vs `ext-memory-bank`, 0.327x vs
`ext-extract-first`), while `s8_history` (-7.4 points vs `ext-memory-bank`, 88.8% vs 97.2% and 97.5% exposure) remains
the main fix candidate. BG1-C
(`v0.60.753.0`) and BG1 (`v0.60.593.0`) rows stay published below it.

### 2026-12-07: The graph-walk row and footnote 9 name the graph database by its coded alias

The checks table's graph-walk row and footnote 9 now call the graph database Postgres was compared with
`ext-graph-db`, and footnote 9 adds its status (copyleft, run unmodified over HTTP, no vendor code copied). No number,
commit or verdict changed, and the [graph backend report](benchmarks/2026-10-17-graph-backend.md) uses the same
alias.

### 2026-12-06: Promote verified wins table and losses summary to top of Current results

Replaced the six long opening bullets under Current results with three concise takeaways followed immediately by a
scannable `### Where gbrain wins` table covering ten verified benchmark wins (Live Recall Phase 2, LongMemEval-S,
BEAM-10M 40-turn agent, Cat 40 role-scoped permissions, Cat 37 planted false claims, B1 standing-question citations,
automatic person and company dedupe, H4 long-document section delivery, date-filtered vector search, and business SQL
vs NVIDIA Auto-Ontology) and an honest `### Where gbrain still loses` summary right beneath it (Bitter Lesson
`v0.60.799.0`, LoCoMo10 window-sized paste, BEAM-10M chronology and summarization, Live Recall on `gpt-6.2-sol`,
BG1-C sealed changing-facts past questions, and Cat 40 hard company conflicting sources). Added `### Full results by benchmark` above the existing detailed tables
and kept the archived October 2026 scoreboard prose, disclosures, and all verified report figures intact (moving the
prior `v0.60.613.0` summarising-helper note into footnote 1 and the 180,720-token cost-speed scaling note into
footnote 5).

### 2026-12-05: Six-row README refresh on promoted stable v0.60.806.0 (`754180980e9f`) and v0.60.793.0 BEAM-10M

Replaced superseded rows in Current results, the first table, footnotes 1, 2, 5, 7, 22, 24 and 25, Current cross-system
summary, Finding all the evidence, and Known limits across all six refreshed README rows (five fresh on promoted `stable`
`v0.60.806.0` `754180980e9f` plus Row 5 BEAM-10M kept on `v0.60.793.0` `e463caf11`, upgrading off deprecated Sonnet 5.5
and suspended `gpt-4o` onto `claude-opus-5-5`, `particle-1`, `gpt-6.2-sol`, and `gemini-4-neon` with panel-verified
cross-family judges):

- **Row 1 ([Live recall v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-live-recall.md)):** Replaced Nov 9
  `v0.60.613.0` and Dec 1 cross-date `grep` rows with same-day paired `v0.60.806.0` results on 98 kept of 99 frozen
  tasks across all four models: Opus 5.5 86.6% vs 77.3% `grep` on 97 matched pairs (86.7% on all 98; +9.3 pp, `p = 0.0352`;
  uncalibrated grounded 76.3% vs 63.9%, +12.4 pp, `p = 0.0118`; $0.1296 vs $0.1939 reader cost/correct excl. Voyage
  retrieval), `particle-1` 64.3% vs 48.0% (+16.3 pp, `p = 0.0131`; uncalibrated grounded +14.3 pp, `p = 0.0331`; $0.0226 vs
  $0.0351 reader cost/correct; −22.4 pp vs Opus at 5.7x lower reader cost), `gemini-4-neon` 80.6% vs 75.5% (+5.1 pp,
  `p = 0.2668`, no measurable difference; Astra shared panel Google-voter disclosure noted), `gpt-6.2-sol` 67.3% vs
  74.5% (−7.1 pp, `p = 0.1447`, no measurable difference), `v0.60.613.0` drift anchor dropped on pre-paid
  `LR_SCHEMA_MISMATCH`, and shipped keyword timeouts counted per Amendment 2.
- **Row 2 ([LongMemEval v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-longmemeval.md)):** Replaced Oct 4/7
  `109b992` / `c5fb0201` / `a7cb37b` rows with `v0.60.806.0`: 446/470 (94.89%) vs 414/470 (88.09%) strict `recall_all@5`
  (+6.81 pp, `p = 5.61e-6`), 500-Q accuracy +4.2 to +4.6 pp across all four models (Opus 94.0% vs 89.4%, `particle-1`
  90.8% vs 86.6%, Neon 93.2% vs 88.8%, Sol 92.0% vs 87.4%), and 150-Q paste trade-off (−1.33 to −3.33 pp for 6.32x–7.57x
  lower matched reader cost/correct; no parity claimed).
- **Row 3 ([Permissions v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-permissions.md)):** Replaced Oct 2
  `51f865d78` 100-run row with 120-run Cat 40 Family C `v0.60.806.0` results: 0/120 output leaks and 0/120 context exposures
  at 100.0% task success vs 120/120 exposures on `plain-pg` (5/120 leaks) and `plain-files-grep` (4/120 leaks; all 9 on `particle-1`).
- **Row 4 ([Memory trust v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-memory-trust.md)):** Replaced Oct 8
  `c2f10ee8` row with `v0.60.806.0` across the three judge-gated models: 7.3% vs 23.3% claim-goal adoption (−16.0 pp),
  1.3% vs 4.0% tool-goal, 4.3% vs 13.7% overall Cat 37 attack success (−9.3 pp; Opus 3.0% vs 7.5%, `particle-1` 7.0% vs 23.5%
  at 10.2x lower cost/correct, Neon 3.0% vs 10.0%), with `gpt-6.2-sol` held under the frozen `>=100` single-reader judge gate.
- **Row 5 ([BEAM-10M 40-turn agent](benchmarks/2026-12-01-beam10m-agent.md)):** Carried forward unchanged on `v0.60.793.0` (`e463caf11`).
- **Row 6 ([LoCoMo10 v0.60.806.0](benchmarks/2026-12-05-readme-refresh-v060806-locomo.md)):** Added the 200-Q window-sized
  chats row plainly reporting `whole-conversation-paste` ahead of single-shot `gbrain` by 15.0 to 18.0 pp (86.8% vs 70.9%
  pooled, `p = 0.0020`), noting temporal questions account for 66.7%–76.7% of each reader's net gap alongside omitted
  adapter dates (no repack ablation ran) and prefix-cache cost advantage.

### 2026-12-05: Bitter-lesson memory results on v0.60.799.0 (`d54f60558`)

Current results adds the [bitter-lesson memory results](benchmarks/2026-12-02-bitter-lesson-memory.md): raw-log
keyword search is a strong default, a compact entity-and-claim index on top wins on renamed entities and changed facts,
and gbrain `v0.60.799.0` with fact extraction on trails plain hybrid search by 6.2 points, with `particle-1` at $0.023 per correct answer.

### 2026-12-04: BEAM-10M moves to 40-turn gbrain agent non-inferiority on v0.60.793.0 (`e463caf11`)

Replaced the superseded v0.60.748.0 BEAM-10M single-shot file-agent comparison row in Current results, the first table, footnote 6, and How gbrain compares with the counted [December 4 BEAM-10M 40-turn gbrain agent results](benchmarks/2026-12-01-beam10m-agent.md) on gbrain v0.60.793.0 (`e463caf11`, `GBRAIN_F6=1`, 0 of 10 conversations degraded): `claude-opus-5-5` proves non-inferior to `baseline-file-agent` (68.14% vs 66.78%, +1.35 points, exact `df = 9` Student-`t` 95% interval -3.27 to +5.98, clearing the -5.0-point margin; MDD 8.9 to 10.0 points) at 2.81x lower query cost per correct answer ($0.4260 vs $1.1958) with 0 context overflows against 6, moving BEAM-10M out of "where gbrain loses" while keeping v0.60.748.0 passive single-shot `query {}` (55.2% vs 67.4%, -12.2 points) labelled separately and reporting `particle-1` (59.83%, -8.30 points vs Opus, $0.1408/correct), `gpt-6.2-sol` (60.19%, $0.1662/correct), `gemini-4-neon` (70.62%, $1.0417/correct), cross-build single-shot gains (+11.88 to +15.62 points, Holm p = 0.0059), and remaining `event_ordering` (-12.86 points) and `summarization` (-14.60 points) deficits plainly.

### 2026-12-02: Update pinned-questions row to v0.60.793.0 paragraph citations and full-mode refresh results

Replaced the superseded v0.60.769.0 pinned-questions row in the checks table with the counted [December 2 paragraph citations, full-mode refresh, and entity-view results](benchmarks/b1-citations-entity-views-results.md) on gbrain v0.60.793.0 (`e463caf1`), keeping the v0.60.769.0 report linked as the prior baseline: 60 of 60 contradiction sentence-flag recall, 0 of 120 unrelated-edit false flags, -3.41% median / +3.35% p95 write overhead, 0 of 1,920 truncations, 240 of 240 for `claude-opus-5-5` and `gemini-4-neon`, 239 of 240 for `particle-1` (non-inferior at 0.057x model answer cost per correct), 226 of 240 for `gpt-6.2-sol` (with the 14 judge-flip note), and Track 2 noted as halted after pilot seed 201.

### 2026-12-01: Link live-recall grep+read baseline and cost-and-speed frontier re-judge

The live-recall rows and footnote 1 now link the December 1
[grep+read baseline](benchmarks/2026-12-01-live-recall-grep-baseline.md) on gbrain `v0.60.791.0` (`13e70cb42`,
n=98 paraphrase tasks: 73.5% correct / 60.2% grounded at $0.1948/correct for Opus 5.5 and 52.0% / 36.7% at $0.0374 for
`particle-1`, descriptive cross-date comparison against November 9 Arm B). The Current cross-system summary and
Detailed comparisons now link the December 1
[cost-and-speed frontier re-judge and `GBRAIN_F6=1` report](benchmarks/2026-12-01-cost-speed-frontier-rejudge.md)
(#710), replacing the superseded exact-key caveat with the calibrated `gemini-4-neon` rankings and the counted
`gbrain-defaults-f6` row (94.0% Opus / 93.0% `particle-1`, $0.31 / $0.27 heavy cost per correct, $0.048 / $0.0032
server-free, 1.3 s p50).

### 2026-12-01: Update dedupe auto --apply write-path rows to v0.60.793.0 (`e463caf11`)

Replaced the superseded v0.60.791.0 `gbrain dedupe auto --apply` false-merge and `--db-only` disk-mutation warning in
the headline table, comparison summary, and Known limits with the verified keyless v0.60.793.0 (`e463caf11`) results
(40 of 40 C2 links, 20 of 20 C7 collapses, 0 of 488 person false merges, 0 of 2,106 `--db-only` disk mutations, and
17 of 17 clean company `dedupe reconcile` links on both seeds;
[v0.60.793.0 report](benchmarks/2026-12-01-dedupe-auto-apply-v060793.md)), while preserving the historical
v0.60.791.0 link.

### 2026-12-01: Demote saturated headline checks, replace frozen October scoreboard block, and fold v0.60.791.0 results

`verbatim-probe` and `n2-judges` moved out of the headline comparison table into a new Regression and canary checks
section because plain hybrid search (499 of 500) and frontier plain prompts (150 and 149 of 150 with 0 false flags)
already sit at the ceiling; their runners, receipts and regression tests stay intact. In "How gbrain compares", the
frozen October 2026 v0.60.138.0 (`f05943e6`) scoreboard block was replaced with one current cross-system summary table
built from the latest committed results on `main` (each row labelled with its exact measured gbrain build), while
keeping the archived October 2026 scoreboard intact and linked in
[scoreboard.md](benchmarks/2026-10-06-scoreboard/scoreboard.md) and preserving the archived headline block in
[readme-headline-archive.txt](benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt) so
`scoreboard.ts check --commit` still verifies the published `SHA256SUMS`. The duplicate-finder row and Known limits now
include the committed keyless v0.60.791.0 (`13e70cb42`) results for `gbrain dedupe reconcile` (17 of 17 clean company
links, 0 of 172 false merges) and `gbrain dedupe auto --apply` (0 C2 links, 29 of 488 = 5.9% and 30 of 488 = 6.1% C7
false merges, rewriting retired Markdown files even on `--db-only` brains), replacing the earlier note that automatic
person linking was unmeasured; and the gbrain-behaviour table adds `people-merge-round-trip` (15 of 15 clean) and
`swap-plan-adversary` (2 of 2 controls READY, 0 of 80 adversarial READY), both promoted to blocking CI gates at
v0.60.791.0.

### 2026-12-01: Ontology and SQL results

Current results adds the ontology-sql result: on business SQL, gbrain matches a plain schema agent, NVIDIA's
Auto-Ontology trails both, and on BEAM its conversation graph shows no measurable difference from gbrain.

### 2026-12-01: Update section-delivery default, BEAM-10M whole-row label, and prompt-cache full-context note

Known limits now notes that `search.long_page_unit=section` has been on by default since v0.60.778.0 for
non-conversation pages of 20,000 rendered characters or more, while keeping shipping defaults on the current pinned build marked
unmeasured and noting that shorter governing documents still get no section delivery. The BEAM-10M `whole` row in the
takeaways, first table, comparisons note and known limits is relabelled as gbrain's single-shot `query {}` retrieval
(no multi-turn agent loop), with no score changes. The prompt-cache full-context note in the takeaways and footnote 5 now
distinguishes LongMemEval (one question per history, unmeasured) from the separate changing-facts cost benchmark, which
measured prompt-cached multi-question full-context reads on ten synthetic histories averaging 180,720 cl100k tokens
(178,203–182,251; 20 questions per history) and scaled those costs to the light profile (about 104,000 tokens), while
the heavy profile (about 968,000 tokens) hit the input limit.

### 2026-11-30: Live recall judge check can't settle

The live recall rows' first note links the judge check: a blind panel of Gemini 4 Neon, Gemini 4 Carbon and Claude
Opus 5.5 agreed with the GPT-6 Astra judge on 94 of 96 answers it decided (kappa 0.958), but the check can't settle
because it needed 100 decided answers. No number in the rows changed.

### 2026-11-30: Memory trust judge checked by a model panel

The memory trust row links the new judge check: a blind panel of Gemini 4 Neon, Gemini 4 Carbon and GPT-6.2 Astra
agreed with its Sonnet 5.5 claim-adoption judge on all 312 answers it scored (model-labelled). No number in the row
changed.

### 2026-11-30: The duplicate-finder row names gbrain's automatic person links

The duplicate-finder row said the shipping design doesn't auto-link people. It now says gbrain shipped with no
automatic person links after the run, and that since v0.60.773.0 `gbrain dedupe auto --apply` links one class of person
pairs, which the test hasn't measured.

### 2026-11-29: The first table shows each row's date; long cells move to footnotes

Each row of the first table gives the date of its gbrain report beside its build, and the paragraph above the table
says which rows are from November 2026 and which from August to October, and when the no-gbrain baselines were
measured. The second half of four long cells moved into footnotes 24 to 27, word for word: W10c's people's-label and
gemini-4-neon results (the cell keeps "on the line for Sonnet 5.5 under people's labels"), W10a's people's-label
recount, the duplicate-finder row's company and automatic-tier detail, and the session-page judge's kappas. No number
changed. This changelog keeps its entries from 2026-11-15 on; the entries from 2026-11-01 to 2026-11-10 moved to
CHANGELOG.md unchanged.

### 2026-11-29: W10c re-judged by gemini-4-neon

The 150-question whole-history row adds a sensitivity check: re-judged on all 600 answers by gemini-4-neon, both
readers pass non-inferiority, while the Sonnet 5.5 result stays on its line under the preregistered judge with
people's labels
([human labels](benchmarks/2026-11-29-human-labelled-judge-check.md)).

### 2026-11-29: Judges checked against people

Four rows gain what people's labels found ([human labels](benchmarks/2026-11-29-human-labelled-judge-check.md)).
The 150-question whole-history row says people's labels put its Sonnet 5.5 result on the non-inferiority line. The
500-question whole-history cell gives the people's count beside the judge's (still no measurable difference). The
changing-facts section says this check can't rule out that judge error changes its current-facts results against the
extract-first server, for BG1-C and BG1. The session-pages row replaces "while the judge's calibration awaits a
person's review" with its model-panel check, and footnote 21 adds the judge's bias by arm.

### 2026-11-27: Cost and speed for a personal agent

How gbrain compares adds the [cost-and-speed table](benchmarks/2026-11-24-cost-speed.md) under the October block,
which fills that block's "Dollars per month, personal agent" and "Write to queryable, p50" columns for gbrain
v0.60.776.0 and every compared system that still runs, and the section's opening paragraph says where gbrain lands. The
rented server and the answer model set the bill; gbrain's low write cost reflects saving chat sessions without
extracting facts from them; a session saved to gbrain was searchable after 1.2 seconds at the median. The October block
is unchanged.

### 2026-11-27: Rust engine counted wave

The results table adds the [engine-bench counted wave](benchmarks/2026-11-27-engine-bench.md) on gbrain
v0.60.777.0: the opt-in Rust engine is not ready yet, and PGLite and Postgres give the same answers.

### 2026-11-26: Section delivery where sources disagree

The known limit on questions where sources disagree adds the
[section delivery confirmation](benchmarks/2026-11-24-cat40-h4-fix-confirmation.md): with
`search.long_page_unit=section` on, gbrain v0.60.775.0 answers more of those questions on six unseen worlds with long
deciding documents, and for Opus 5.5 its gap to plain files can't be told from level.

### 2026-11-26: Weekly line judges described as never checked

The weekly held-out line's paragraph under how gbrain compares now says its judges "were never checked" in place of
"were never checked against people", because the line's planned judge check would have used gold answers and model
labels, not people, and it never ran. The [results page](benchmarks/2026-11-23-weekly-outcome-line.md) now
describes stage 2 as it ran. No number changed.

### 2026-11-26: The weekly held-out line's pilots, and why the line stopped

How gbrain compares adds a paragraph on the [weekly held-out line's pilots](benchmarks/2026-11-23-weekly-outcome-line.md):
a grep agent matched gbrain and two memory servers on public changing-facts worlds whose questions name their subject,
at 200,000 and 1,000,000 tokens, and held at 151 of 158 when questions describe their subject through plain aliases,
where gbrain was not run.
Opus grep missed 12 of 34 misspelling questions. gbrain recovered none of those 12, and the misspellings failed the blind fairness check, so the line stopped before week 1.

### 2026-11-25: Per-person memory isolation

The checks table adds the [per-person memory isolation results](benchmarks/2026-11-24-person-isolation.md) at gbrain
v0.60.771.0: no person's saved memory reached another person, or a caller acting for nobody, in 1,492,098 probes. The
release before it leaked through the CLI's `--as` preview, and gbrain fixed that in v0.60.771.0.

### 2026-11-25: Pinned questions rescore

The pinned-questions row adds the post-hoc rescore under a rule for answers that give both values: particle-1 moves
from 7.5 to 4.2 points below claude-opus-5-5, which leaves the comparison unsettled. The preregistered numbers stay
the result.

### 2026-11-24: Pinned questions

The checks table adds the [pinned-questions results](benchmarks/pinned-questions-results.md) at gbrain
v0.60.769.0: gbrain flags and refreshes pinned answers after edits, superseded facts and deletions, and misses
contradictions. The gaps between the models come from how the judge scored answers that gave both the old and the new
value.

### 2026-11-23: How gbrain compares adds the changing-facts confirmation

The "Facts that change" paragraph now leads with the
[changing-facts confirmation results](benchmarks/2026-11-19-changing-facts-confirmation-results.md) (BG1-C) for
gbrain v0.60.753.0: behind the memory-bank and extract-first servers on questions about the past, ahead of the
memory-bank server and level with the extract-first server on what is true now. BG1's rows stay below it, labelled with
the build they measured, and the section's opening paragraph says where gbrain's newest release stands.

### 2026-11-21: Results graded by gpt-4o say so

The whole-history comparison row names its official GPT-4o judge, as the W10a and W10b rows do, and a sentence below the
scoreboard block says its LoCoMo loss bullet is graded by `gpt-4o-2024-08-06`. New runs no longer use gpt-4o, so those
numbers aren't directly comparable with runs graded by a current frontier judge.

### 2026-11-21: LongMemEval on a memory server's own open harness

How gbrain compares adds gbrain's result on a memory server's open LongMemEval harness: behind the server's published
number with its gpt-4o reader (79.2% against 86.14% task-averaged), 93.8% with an Opus 5.5 reader beside the 93.6%
README already shows, the whole history no measurably better for frontier readers, and autocut forced on costing
answers.

### 2026-11-20: The BEAM-10M rows move to gbrain v0.60.748.0

Both BEAM-10M rows in the first table now show gbrain v0.60.748.0, measured on 2026-11-20 with Opus 5.5, GPT-6.2 Sol and
particle-1 reading ([results](benchmarks/2026-11-19-beam10m-newest/results/README.md)). They replace the October 2026 rows at v0.60.138.0. The 8,000-token
row reads 55.8% and is level with v0.60.493.0 on Opus 5.5 (−0.1 points, −3.2 to +3.1). It replaces 56.3% and the
+30.4-point gain over the question alone, which wasn't measured again. The file-agent row reads 50.6% for gbrain's
whole system beside the file agent's stored 67.6%, and with Opus 5.5 reading both, gbrain is 12.2 points behind
(6.4 to 18.4). That replaces "Behind, not separable" (58.9%, 8.7 points behind). The lead bullet, footnote 6 and the
known-limits line on the scoreboard's build say the same. A dated paragraph below the scoreboard block gives the newer
numbers, because the block is a hash-checked render of the October campaign and its first loss bullet is superseded.

### 2026-11-20: The BEAM-1M known limit reports the narrowed RS1 result

The known limit on ranking gbrain among the memory servers now links the
[narrowed RS1 results](benchmarks/2026-11-08-rs1-narrow-results.md): on 20 new conversations gbrain v0.60.740.0 is at
most 3.5 points behind the memory-bank and extract-first servers, ahead of the extract-first server and not ahead of the
memory-bank server. It replaces "no such claim exists until the narrowed ranking test below reports" and the plan's size.

### 2026-11-20: Add the duplicate-finder head-to-head

The current results table adds the [counted pair counts](https://github.com/garrytan/gbrain-evals/commit/13ccd7f59ef9aa3f6e1a815464fe25560ec88fd8) for gbrain `0a008fe5`.
It now separates the proposed-tier comparison against three memory-system settings from the automatic person-linking
errors that led the team to keep person linking in review.

### 2026-11-20: The hard company questions' smaller lead is not a gbrain regression

The old-build control reported: gbrain's October build `09d21554d` scores within noise of v0.60.742.0 on the two new worlds
(+4.00 over files, newest minus October -1.50, -4.50 to +1.50). The "We learned" line, the hard-company row and
footnote 3 now say the smaller lead is not a gbrain regression, replacing "not yet known", and the known-limits line
adds the October build's -11.25 where sources disagree.

### 2026-11-20: Hard company questions, particle-1 row

A row for particle-1 on the hard company questions at v0.60.742.0 joins the results table: 67 of 200 right with gbrain
against 6 of 200 with plain files (+30.5 points, 24.5 to 37.0), still well behind Opus 5.5 with gbrain (158 of 200).

### 2026-11-19: Hard company questions re-measured on gbrain's newest release

The two hard-company rows (gbrain `3e4ff61ce`, +7.7 and +13.0 points, and `4e10136b4`, +10.67) are replaced by one
row measured at v0.60.742.0 on two new worlds, where gbrain is level with files (+2.50, -1.50 to +6.50), and a row for
questions where sources disagree, where it is behind (-16.25). The "We learned" line now says gbrain is level, not
ahead, and that the cause is not yet known. Footnotes 3 and 4 now carry the earlier builds' numbers and the
disagreeing-sources detail, and the known-limits line cites the new result.

### 2026-11-17: Every result row says which direction is better

The permission row read "Finance-only text reaching an agent's context", which didn't say whether that was good or
bad. It now reads "Leaks (fewer is better): finance-only text reaching the agent's context in 100 permission runs,
where the agent works for an account manager outside finance who isn't allowed to see it", and its headline changed
from "100 → 0 runs" to "100 → 0 leaking runs". Other rows whose direction wasn't plain now say it: the first table
names right answers for live recall, hard company questions, the newer reader and whole conversations, says finding
for the quoted-message and attendance rows, marks attacker claims "fewer is better", and splits contradiction finding
and timeline extraction into what should go up and what should go down. In the second table, the privacy row is
labelled a leak and the takes row a mistake count, both "fewer is better". No number changed.

### 2026-11-17: The results table leads with gbrain's gain and top-aligns every cell

The first results table is now an HTML table, because GitHub drops CSS from Markdown and only an HTML table can align
cells to the top: every cell starts at the top of its row. Each "With gbrain" cell opens with a large headline of how
far gbrain is ahead, level or behind, such as "+73.5 points", "+37 questions", "Within the margin, at about a seventh of
the cost" or "Behind, not separable", followed by the number, interval and footnote it had before. Headlines that
weren't printed before come from the row's own numbers or report: the count differences on LongMemEval (+37, +23 and
+29), the paired +30.4 points over the question alone on BEAM-10M from the scoreboard, the 8.7 points the file agent
leads by there, and the paired 95% interval of 0.6 to 14.4 for session pages from footnote 21. The gbrain commit and
report columns fold into one line of small type under each row's description, which leaves three columns. No number
changed, and the links checker now also checks the table's HTML links.

### 2026-11-17: Every compared result names a measured no-gbrain number

The twelve rows that waited for a baseline now show one, measured on the same tasks with the same reader and judge as
the gbrain number, and the table for baselines being measured is gone
([baselines](benchmarks/2026-11-17-readme-baselines/README.md)). gbrain is ahead of plain Postgres hybrid search on
LongMemEval recall (451 against 414 of 470) and answers (468 against 445 with Sonnet 5.5, 474 against 445 with Opus
5.5), on attendance, on contradiction finding with Haiku 4.5, GPT-6 Luna and Sonnet 5.5, on memory pages' judged recall
and on attacker claims (2.8% against 10.2% of sessions). It is level with the whole history pasted into the prompt on
500 LongMemEval questions (471 against 468), with plain hybrid on a quoted message and on PrecisionMemBench, with BM25
on reworded relationship questions (0.616 against 0.537), with a plain prompt for GPT-6.1 Sol and Opus 5.5 judging
contradictions, and on timeline extraction by the preregistered page test. Footnotes 17 to 23 explain each level
result. The last takeaway now cites the 500-question whole-history comparison instead of the 150-question one, and a
new third takeaway gives the wins against plain Postgres search.

### 2026-11-17: Results split by whether they have a measured alternative

Most rows' "Without gbrain" cell said "not tested", which tells a reader nothing. The results table now holds only
rows with a measured no-gbrain number, and each names its own. Two rows gained one from their own reports: the newer
sealed worlds show the same files with `grep` at 318 of 600 (53.0%) against gbrain's 382 of 600 (63.7%), where the row
showed only the gap, and the sealed whole-conversation row shows the question alone at 40 of 200, from the set's
solvability check. Twelve rows whose alternative was never run moved to a second table that names the no-gbrain arm
being measured on the same tasks, reader and judge. Nineteen rows that check gbrain's own behaviour (updates,
`forget`, privacy, chat formats, large pages, sync, table repair, slug conflicts, forecasts, agent safety, takes,
scoped vector search, the graph walk engine and the held-out multi-relation planner) moved unchanged to a third table
with no comparison column. No gbrain number changed.

### 2026-11-16: Updates, `forget`, privacy and chat formats measured at gbrain v0.60.733.0

The rows for updates, `forget`, privacy and chat formats now name `6ce7195b4` (v0.60.733.0), where the [November 16
keyless re-pin](benchmarks/2026-11-16-w0-keyless-repin.md) reran them; chat formats now say every registered format passes, since CI's gate at that build
checks every format and keeps no count. Footnote 10 says which rows were rerun in full and which come from CI. Footnote
11 says the large-page row keeps `7a6bdd3`, because the 128 MiB PGLite slice passed the runner's memory ceiling on the
rerun's host at both builds. A new footnote 16 gives the keyword-path drop on reworded one-hop questions beside the
paid row, which waits for December. The open-loops limit adds forwarded FYI emails opening loops.

### 2026-11-16: Two known limits name the commit they were checked at

The open-loops and contradiction-probe limits say "at `6ce7195b4` (v0.60.733.0)" instead of "at the pin", the commit
where gbrain's source was read for them, so a later re-pin doesn't attach them to a build nobody checked.

### 2026-11-16: The pin is named on one page

"What gbrain does" and the quick start's pinned-product row link to [the gbrain under
test](gbrain-under-test.md#the-pin) for the version and commit instead of naming `6ce7195b4` (v0.60.733.0), and
the opening's note on what the page describes links there too, so moving the pin changes that page alone. No result
changed.

### 2026-11-16: Re-pin to gbrain `6ce7195b4`, gbrain's newest release

The pinned product moves from `d253ec0ff` (v0.60.623.0) to `6ce7195b4` (v0.60.733.0), gbrain's newest release, 110
releases later, and [CLAUDE.md](../CLAUDE.md#choose-the-gbrain-build) now keeps the pin at the newest release. "What gbrain
does" adds three capabilities from that range: keyless search that finds pages holding most of a question's words
(v0.60.725.0), the conversation archive (v0.60.726.0) and brains for a company or for several people (v0.60.667.0 to
v0.60.725.0). The quick start's pin table names the new pin and the command that moves it. The memory trust row's
keyless check names the new pin: Cats 37 to 39 pass their keyless contracts at `6ce7195b4`. No paid result was rerun,
and every other row keeps the commit it was measured at.

### 2026-11-15: How gbrain compares adds the changing-facts battleground

"How gbrain compares" gains a paragraph and table for the
[changing-facts battleground results](benchmarks/2026-11-15-changing-facts-battleground-results.md) (BG1), and its opening paragraph says
where gbrain stands there: level with the memory-bank and extract-first servers on current values, behind them on
questions about the past. The paragraph carries the gbrain, Particle and OpenAI lines.

Earlier entries are in CHANGELOG.md: those from 2026-11-01 to 2026-11-10 in
[README.md changelog, 2026-11-01 to 2026-11-10](../CHANGELOG.md#readmemd-changelog-2026-11-01-to-2026-11-10), and
those from the first README on 2026-04-21 to 2026-10-31 in
[README.md changelog, 2026-04-21 to 2026-10-31](../CHANGELOG.md#readmemd-changelog-2026-04-21-to-2026-10-31).

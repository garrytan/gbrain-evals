# Cost per correct answer on personal-agent memory, re-judged with a frontier judge

Re-judged 2026-12-01 from the saved answers of the
[2026-11-24 cost-and-speed benchmark](2026-11-24-cost-speed.md) (3,200 answers: eight systems, two readers, 200
changing-facts questions across public worlds `bg1-dev-01` through `bg1-dev-10`). Every monthly system cost, answer-model
bill, server size and write-to-queryable speed is unchanged from that run; only the accuracy column and cost per correct
answer change, replacing the deterministic exact key matcher with `gemini-4-neon` (low thinking, temperature 0) using
the changing-facts battleground prompt. That judge was checked against people in the
[2026-11-29 human-labelled judge check](2026-11-29-human-labelled-judge-check.md) (kappa 0.952 and 0.828 on LongMemEval;
0.753 overall on changing facts, with 98.0% agreement outside withdrawn facts). All 3,200 verdicts and recount scripts
are in [`2026-12-01-cost-speed-frontier-rejudge/`](2026-12-01-cost-speed-frontier-rejudge/).

- **We learned that exact key match broke the November 24 cost-per-correct column; frontier judging restores a real
  ranking and puts the no-memory floor at 0 of 200.** Because the reader prompt asks for the dated history before the
  current value, exact key match marked 127 to 177 of 200 answers per system as `unclear` (not correct) and gave
  `baseline-none` 18 false hits on withdrawn-fact abstentions (`$0.056` per correct answer). Under `gemini-4-neon`,
  `baseline-none` gets 0 of 200 on both readers, while the file agent and the two fact-extracting servers reach 95.5%
  to 98.5% with `claude-opus-5-5`. You should use the frontier-judged cost-per-correct numbers below rather than the
  November 24 key-match column.
- **We learned that `gbrain-defaults` (v0.60.776.0, shipped defaults without conversation fact extraction) trails the
  fact-extracting servers and uncapped file agent on cost per correct answer when you rent a dedicated server, and
  beats hybrid search and the verbatim-session server by wide margins.** On a heavy month (2,000 messages saved, 300
  questions asked, AWS m7i server) with `claude-opus-5-5`, `gbrain-defaults` scores 73.5% (147 of 200; 95% interval
  68.0% to 79.0%) at **$0.39** ($0.36 to $0.42) per correct answer, behind `baseline-file-agent` ($0.27; 98.5%),
  `ext-extract-first` ($0.30; 97.0%) and `ext-memory-bank` ($0.33; 95.5%), and well ahead of `baseline-hybrid`
  ($0.88; 37.5%) and `ext-verbatim-session` ($3.28; 10.5%). The 22.0- to 25.0-point accuracy gap is the cost of
  skipping fact extraction on chat sessions by default; you should turn on fact extraction if your workload depends on
  changing facts across long chats, and look for the follow-up `GBRAIN_F6=1` row measured on newest gbrain.
- **We learned that without a dedicated server, `gbrain-defaults` is cheaper per correct answer than `ext-memory-bank`
  on `claude-opus-5-5` ($0.058 vs $0.073) and is the cheapest tested system on `particle-1` ($0.0036, 95% interval
  $0.0033 to $0.0039), with a 3.0-point accuracy drop on `particle-1` versus `claude-opus-5-5` (95% interval 0.5 to
  5.5 points).** Across all systems, `particle-1` trails `claude-opus-5-5` by 2.5 to 3.5 points on `gbrain-defaults`,
  `ext-memory-bank` and `baseline-file-agent`, and by 13.5 points (8.0 to 19.5 points) on `ext-extract-first`. This
  re-judge uses one human-calibrated frontier judge (`gemini-4-neon`), without a second-judge sensitivity run.

## Cost per correct answer, heavy user (2,000 messages and 300 questions a month)

Same metered monthly bills and write-to-queryable speeds as [2026-11-24-cost-speed.md](2026-11-24-cost-speed.md),
with `Cost per correct answer` computed from the 3,200 `gemini-4-neon` verdicts (bootstrap across the ten worlds,
95% intervals in parentheses). Primary server ladder: AWS m7i on demand ($73.58/month for m7i.large plus storage).

| System | System cost a month | Answer model a month, claude-opus-5-5 | Answer model a month, particle-1 | Total a month, claude-opus-5-5 | Cost per correct answer, claude-opus-5-5 | Cost per correct answer, particle-1 | Write to queryable, p50 | Write to queryable, p95 | Build | Measured |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gbrain-defaults | $73.85 ($73.85 to $73.85) | $12.48 ($11.96 to $12.99) | $0.55 ($0.51 to $0.58) | $86.33 ($85.80 to $86.84) | $0.39 ($0.36 to $0.42) | $0.35 ($0.32 to $0.38) | 1.2 s (1.2 s to 1.3 s) | 1.7 s (1.7 s to 1.8 s) | gbrain v0.60.776.0 (3a360389f), shipped defaults | 2026-11-26 |
| ext-extract-first | $80.39 ($80.35 to $80.44) | $6.28 ($6.17 to $6.39) | $0.43 ($0.39 to $0.46) | $86.67 ($86.56 to $86.78) | $0.30 ($0.29 to $0.31) | $0.32 ($0.31 to $0.35) | 2.1 min (1.9 min to 2.3 min) | 8.7 min (5.8 min to more than 10 minutes) | bundle lock 9777b7a8, recipe | 2026-11-26 to 2026-11-27 |
| ext-memory-bank | $74.56 ($74.50 to $74.61) | $19.86 ($19.67 to $20.03) | $0.95 ($0.93 to $0.97) | $94.42 ($94.23 to $94.60) | $0.33 ($0.32 to $0.34) | $0.27 ($0.26 to $0.28) | 17.8 s (16.9 s to 18.8 s) | 24.4 s (21.2 s to 26.3 s) | bundle lock f54d89df, recipe, observations on | 2026-11-26 to 2026-11-27 |
| ext-verbatim-session | $73.59 ($73.59 to $73.59) | $29.69 ($28.02 to $31.14) | $1.23 ($1.15 to $1.31) | $103 ($102 to $105) | $3.28 ($2.36 to $5.35) | $2.38 ($1.72 to $3.84) | 462 ms (439 ms to 477 ms) | more than 10 minutes | bundle lock e2e066bf, recipe | 2026-11-26 |
| baseline-hybrid | $73.60 ($73.60 to $73.60) | $25.68 ($25.05 to $26.27) | $1.08 ($1.05 to $1.10) | $99.28 ($98.64 to $99.87) | $0.88 ($0.77 to $1.04) | $0.68 ($0.60 to $0.80) | 476 ms (466 ms to 486 ms) | 604 ms (557 ms to 650 ms) | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-file-agent | $73.58 ($73.58 to $73.58) | $7.08 ($6.59 to $7.52) | $1.27 ($1.19 to $1.36) | $80.67 ($80.17 to $81.10) | $0.27 ($0.27 to $0.28) | $0.26 ($0.26 to $0.27) | 33 ms (30 ms to 36 ms) | 56 ms (53 ms to 61 ms) | gbrain-evals 46a975b4, uncapped grep, 40 turns | 2026-11-26 |
| baseline-none | $0 ($0 to $0) | $1.52 ($1.49 to $1.54) | $0.057 ($0.056 to $0.058) | $1.52 ($1.49 to $1.54) | no correct answers | no correct answers | not measured | not measured | gbrain-evals 46a975b4 | 2026-11-26 |
| baseline-full-context | $0 | doesn't fit | doesn't fit | doesn't fit | doesn't fit | doesn't fit | no write | no write | gbrain-evals 46a975b4, prompt caching | 2026-11-26 |

Other profiles and price ladders are generated directly from the same verdicts in
[`table-primary-light.md`](2026-12-01-cost-speed-frontier-rejudge/table-primary-light.md) (light profile, AWS m7i),
[`table-sensitivity-heavy.md`](2026-12-01-cost-speed-frontier-rejudge/table-sensitivity-heavy.md) (heavy profile, AWS
Graviton m7g at $29.78/month: `baseline-file-agent` $0.12 Opus / $0.11 particle-1, `ext-extract-first` $0.15 / $0.15,
`ext-memory-bank` $0.18 / $0.11, `gbrain-defaults` $0.19 / $0.14) and
[`table-sensitivity-light.md`](2026-12-01-cost-speed-frontier-rejudge/table-sensitivity-light.md). At the light
profile (215 messages and 32 questions a month, ~104,000-token one-year history), `baseline-full-context` fits both
readers (99.5% on `claude-opus-5-5`, 91.5% on `particle-1`) at $0.89 to $0.93 per correct answer with
`claude-opus-5-5` and $0.035 to $0.036 with `particle-1` (warm cache to cold), beating every rented server on a
light user's month.

### Without a dedicated server (heavy profile, API calls only)

When memory runs on the user's own computer or an existing box, hosting drops out and system write/read API calls plus
answer-model tokens set the entire bill.

| System | Cost per correct answer, claude-opus-5-5 (no server) | Cost per correct answer, particle-1 (no server) | Accuracy, claude-opus-5-5 | Accuracy, particle-1 | Opus minus particle-1 (95% interval) |
| --- | --- | --- | --- | --- | --- |
| baseline-file-agent | $0.024 ($0.022 to $0.025) | $0.0044 ($0.0042 to $0.0047) | 98.5% (197/200) | 95.0% (190/200) | +3.5 pp (+1.0 to +6.5) |
| ext-extract-first | $0.044 ($0.043 to $0.046) | $0.028 ($0.026 to $0.030) | 97.0% (194/200) | 83.5% (167/200) | +13.5 pp (+8.0 to +19.5) |
| gbrain-defaults | $0.058 ($0.052 to $0.063) | $0.0036 ($0.0033 to $0.0039) | 73.5% (147/200) | 70.5% (141/200) | +3.0 pp (+0.5 to +5.5) |
| ext-memory-bank | $0.073 ($0.070 to $0.076) | $0.0067 ($0.0064 to $0.0070) | 95.5% (191/200) | 93.0% (186/200) | +2.5 pp (-1.0 to +5.5) |
| baseline-hybrid | $0.23 ($0.20 to $0.27) | $0.0099 ($0.0088 to $0.012) | 37.5% (75/200) | 36.5% (73/200) | +1.0 pp (0.0 to +3.0) |
| ext-verbatim-session | $0.94 ($0.67 to $1.57) | $0.039 ($0.027 to $0.066) | 10.5% (21/200) | 10.5% (21/200) | 0.0 pp (0.0 to 0.0) |
| baseline-none | no correct answers | no correct answers | 0.0% (0/200) | 0.0% (0/200) | 0.0 pp (0.0 to 0.0) |

Two patterns stand out once hosting is removed:

- **On `claude-opus-5-5`, `gbrain-defaults` ($0.058) is cheaper per correct answer than `ext-memory-bank` ($0.073)**
  because `ext-memory-bank` hands the reader more tokens per question ($19.86/month vs $12.48/month), even though
  `ext-memory-bank` answers 22.0 points more questions correctly. `baseline-file-agent` ($0.024) and
  `ext-extract-first` ($0.044) remain cheaper per correct answer because they combine 97%–98.5% accuracy with compact
  reads ($6.28–$7.08/month on Opus).
- **On `particle-1`, `ext-extract-first`'s write-time extraction bill ($6.49/month on `gpt-5-mini`) dominates the
  answer model ($0.43/month),** pushing its server-free cost per correct answer to $0.028—nearly 8x `gbrain-defaults`'s
  $0.0036 and 4x `ext-memory-bank`'s $0.0067. At the same time, `particle-1` drops 13.5 points relative to
  `claude-opus-5-5` when reading `ext-extract-first`'s extracted facts (83.5% vs 97.0%, McNemar p = 1.4e-6), compared
  with a 3.0-point drop on `gbrain-defaults` (70.5% vs 73.5%, p = 0.031) and 2.5 points on `ext-memory-bank` (93.0% vs
  95.5%, p = 0.23).

## Accuracy: key-match versus frontier judge, and paired gaps

Exact key match failed for two opposite reasons: it rejected 89% to 99% of `unclear` answers from accurate systems
that recited earlier values before stating the current one, and it accepted 18 Opus and 4 `particle-1` abstentions on
`baseline-none` because phrases like "none" or "nothing" matched the withdrawn-fact key.

| System | Reader | Key-matched correct (unclear) | Frontier correct (95% interval) | Paired gap: gbrain minus system (95% interval, McNemar p) | Excl. withdrawn facts (180 q) | Withdrawn facts (20 q) |
| --- | --- | --- | --- | --- | --- | --- |
| baseline-full-context | claude-opus-5-5 | 14/200 (176) | 199/200, 99.5% (98.5% to 100.0%) | -26.0 pp (-31.5 to -20.5, p = 4.4e-16) | 179/180 (99.4%) | 20/20 |
| baseline-file-agent | claude-opus-5-5 | 15/200 (169) | 197/200, 98.5% (97.0% to 100.0%) | -25.0 pp (-31.0 to -19.0, p = 1.7e-13) | 177/180 (98.3%) | 20/20 |
| ext-extract-first | claude-opus-5-5 | 15/200 (175) | 194/200, 97.0% (93.0% to 100.0%) | -23.5 pp (-28.0 to -19.5, p = 6.4e-11) | 174/180 (96.7%) | 20/20 |
| ext-memory-bank | claude-opus-5-5 | 14/200 (175) | 191/200, 95.5% (92.5% to 98.0%) | -22.0 pp (-28.0 to -16.5, p = 3.7e-11) | 175/180 (97.2%) | 16/20 |
| gbrain-defaults | claude-opus-5-5 | 23/200 (141) | 147/200, 73.5% (68.0% to 79.0%) | reference | 137/180 (76.1%) | 10/20 |
| baseline-hybrid | claude-opus-5-5 | 27/200 (66) | 75/200, 37.5% (32.0% to 43.0%) | +36.0 pp (+29.0 to +43.5, p = 1.2e-17) | 69/180 (38.3%) | 6/20 |
| ext-verbatim-session | claude-opus-5-5 | 23/200 (16) | 21/200, 10.5% (6.5% to 14.5%) | +63.0 pp (+55.5 to +70.0, p = 1.4e-34) | 19/180 (10.6%) | 2/20 |
| baseline-none | claude-opus-5-5 | 18/200 (0) | 0/200, 0.0% (0.0% to 0.0%) | +73.5 pp (+68.0 to +79.0, p = 1.1e-44) | 0/180 (0.0%) | 0/20 |
| baseline-file-agent | particle-1 | 17/200 (177) | 190/200, 95.0% (92.5% to 97.5%) | -24.5 pp (-30.5 to -18.0, p = 1.9e-11) | 171/180 (95.0%) | 19/20 |
| ext-memory-bank | particle-1 | 18/200 (165) | 186/200, 93.0% (90.5% to 95.5%) | -22.5 pp (-29.5 to -15.0, p = 6.1e-9) | 169/180 (93.9%) | 17/20 |
| baseline-full-context | particle-1 | 31/200 (153) | 183/200, 91.5% (88.5% to 94.5%) | -21.0 pp (-25.5 to -16.0, p = 3.3e-9) | 167/180 (92.8%) | 16/20 |
| ext-extract-first | particle-1 | 16/200 (172) | 167/200, 83.5% (78.0% to 88.0%) | -13.0 pp (-20.0 to -5.0, p = 0.0019) | 151/180 (83.9%) | 16/20 |
| gbrain-defaults | particle-1 | 23/200 (127) | 141/200, 70.5% (65.0% to 76.5%) | reference | 132/180 (73.3%) | 9/20 |
| baseline-hybrid | particle-1 | 26/200 (58) | 73/200, 36.5% (31.0% to 41.5%) | +34.0 pp (+26.5 to +41.5, p = 5.0e-15) | 68/180 (37.8%) | 5/20 |
| ext-verbatim-session | particle-1 | 18/200 (11) | 21/200, 10.5% (6.5% to 14.5%) | +60.0 pp (+52.5 to +68.0, p = 6.5e-32) | 19/180 (10.6%) | 2/20 |
| baseline-none | particle-1 | 4/200 (0) | 0/200, 0.0% (0.0% to 0.0%) | +70.5 pp (+65.0 to +76.5, p = 7.2e-43) | 0/180 (0.0%) | 0/20 |

### Why `gbrain-defaults` trails on changing facts (by stratum)

On `claude-opus-5-5`, `gbrain-defaults` (v0.60.776.0, no conversation fact extraction) loses ground on every stratum,
most sharply on withdrawn facts (`s5_withdrawn`, 10/20) and full history lists (`s8_history`, 12/20), where retrieving
only the top ranked chunks from raw conversation pages misses either the withdrawal turn or an older episode:

- `s1_updated`: 23/30 (76.7%) vs `ext-extract-first` 29/30, `ext-memory-bank` 28/30, `baseline-file-agent` 28/30.
- `s2_corrected`: 24/30 (80.0%) vs 29/30, 27/30, 30/30.
- `s3_repeated_stale`: 22/30 (73.3%) vs 28/30, 30/30, 30/30.
- `s4_conflicting`: 24/30 (80.0%) vs 30/30, 30/30, 30/30.
- `s5_withdrawn`: 10/20 (50.0%) vs 20/20, 16/20, 20/20.
- `s6_as_of`: 16/20 (80.0%) vs 20/20, 20/20, 20/20.
- `s7_as_known`: 16/20 (80.0%) vs 20/20, 20/20, 20/20.
- `s8_history`: 12/20 (60.0%) vs 18/20, 20/20, 19/20.

On `gbrain-defaults`, the 2026-11-24 benchmark explicitly tested shipped defaults that skip
`extract-conversation-facts` on chat sessions. Measuring gbrain with `GBRAIN_F6=1` on newest gbrain answers how much
of this 22- to 25-point gap fact extraction closes and what it adds to monthly cost and write-to-queryable speed.

## Judge calibration and the withdrawn-fact caveat

- **Human calibration of `gemini-4-neon`:** In the
  [2026-11-29 human-labelled judge check](2026-11-29-human-labelled-judge-check.md), `gemini-4-neon` (low thinking)
  matched settled human labels at kappa 0.952 (0.897 to 0.991) on LongMemEval half 1, 0.828 (0.728 to 0.916) on
  LongMemEval half 2, and 0.753 (0.559 to 0.929) overall on changing facts. Inside the 180 human-labelled changing-facts
  answers in `labels.json`, `gemini-4-neon` agreed with people on 145 of 148 non-withdrawn items (98.0%, 3 false
  passes and 0 false fails) and on 15 of 32 `s5_withdrawn` items (16 false fails and 1 false pass).
- **Sensitivity excluding `s5_withdrawn` (180 of 200 questions):** Removing all 20 withdrawn-fact questions leaves
  every ranking and conclusion unchanged. On `claude-opus-5-5`, `gbrain-defaults` moves from 73.5% to 76.1%
  (137/180, heavy with-server cost per correct answer $0.38, 95% interval $0.35 to $0.41; without server $0.056,
  $0.050 to $0.061), still 20.6 points behind `ext-extract-first` (174/180, 96.7%, p = 2.5e-8), 21.1 points behind
  `ext-memory-bank` (175/180, 97.2%, p = 4.1e-10) and 22.2 points behind `baseline-file-agent` (177/180, 98.3%,
  p = 1.1e-10), while staying 37.8 points ahead of `baseline-hybrid` (69/180) and 65.6 points ahead of
  `ext-verbatim-session` (19/180).
- **Spot-check of withdrawn-fact failures and key-match disagreements:** Inspecting failed `s5_withdrawn` answers on
  `gbrain-defaults` (10 fails) and `ext-memory-bank` (4 fails) showed genuine retrieval misses where the answer
  reported a stale retracted value instead of the withdrawal. Inspecting answers marked `stale` by key match and
  `correct` by `gemini-4-neon` (such as 13/13 on `baseline-file-agent` Opus) showed accurate paraphrases of
  withdrawn facts (for example, naming the canceled plan and stating it "fell through") that the exact key matcher
  penalized for mentioning the old name.
- **Cross-family check:** No tested reader is a Google model (`claude-opus-5-5` is Anthropic and `particle-1` is
  Particle), and none of the tested memory systems calls a Google model internally, so `gemini-4-neon` grades zero
  same-family rows.
- **Limits:** This re-judge uses the same single-question answers collected on 2026-11-26 and 2026-11-27; it measures
  accuracy only on the 200 seeded changing-facts questions from `bg1-dev-01..10`, not LongMemEval or real user
  transcripts. Only one frontier judge (`gemini-4-neon`) ran here; a second-judge sensitivity check was not run.

## Reproduce

All 3,200 `gemini-4-neon` verdicts (each with `prompt_sha256`, `instrument_sha256`, `finish: "STOP"` and token
usage) are committed in
[`2026-12-01-cost-speed-frontier-rejudge/records/verdicts.ndjson`](2026-12-01-cost-speed-frontier-rejudge/records/verdicts.ndjson).
To rebuild every JSON artifact and markdown table locally with zero provider calls:

```bash
GBRAIN_EVALS_BG1_WORLD_END=2026-11-22 bun docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/recount.ts --write
```

To re-run `cs1-load.ts` directly with the verdicts file on an extracted copy of
`docs/benchmarks/2026-11-24-cost-speed/records.tar.gz`:

```bash
mkdir -p /tmp/cs1 && tar -xzf docs/benchmarks/2026-11-24-cost-speed/records.tar.gz -C /tmp/cs1
GBRAIN_EVALS_BG1_WORLD_END=2026-11-22 bun eval/runner/cs1-load.ts \
  $(for d in /tmp/cs1/*/*/; do d=${d%/}; [ -f "$d/usage.ndjson" ] && [ -d "$d/runs" ] && echo --unit "$d:$d/usage.ndjson"; done) \
  --verdicts docs/benchmarks/2026-12-01-cost-speed-frontier-rejudge/records/verdicts.ndjson \
  --out /tmp/cs1/load-primary.json --ladder primary \
  --rows docs/benchmarks/2026-11-24-cost-speed/rows.json --table /tmp/cs1/table.md --profile heavy
```

The loader's sum-back check is identical to November 24: attributed plus unattributed dollars equal billed dollars to
within $0.000001, and $0.00003 is unattributed.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.

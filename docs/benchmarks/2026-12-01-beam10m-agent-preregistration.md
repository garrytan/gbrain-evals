# BEAM-10M 40-turn gbrain agent: preregistration

Written on 2026-12-01 for `GST-4551` (`gbev-audit` A1, Phase 2), the first of two pull requests per experiment (R77:
this preregistration, then one results pull request). No counted S1 cell, no R111 `v0.60.793.0` pilot and no R138
judge-calibration panel run have started. Only the prior Stage-0 mechanical smoke on public BEAM-1M dev conversation
`1m-16` (at `v0.60.791.0`) ran to validate the Phase 1 harness (`#711`) before this plan was frozen. This file is
frozen by its merge commit; any change after launch is a dated amendment under [Amendments](#amendments), never an edit
to the frozen text.

## Question

On sealed BEAM-10M (10 conversations of about 10 to 11 million tokens each, 199 confirmatory questions, never used to
tune gbrain), does letting frontier models (`claude-opus-5-5`, `gpt-6.2-sol`, `gemini-4-neon`) and `particle-1` (in
its own isolated cell) drive gbrain's 40-turn interactive agent tools (`query` with the 5,500-token facts block,
`search`, `get_page`, and `recall`, with `GBRAIN_F6=1` conversation fact extraction at gbrain `v0.60.793.0`) close or
overturn `baseline-file-agent`'s lead over single-shot gbrain retrieval?

The published BEAM-10M loss (`55.2%` vs `67.4%`, `−12.2` percentage points, 95% interval `−18.4` to `−6.4`, Opus 5.5
frontier view in [BEAM-10M on gbrain's newest release](2026-11-19-beam10m-newest/results/README.md)) pitted a single
bare gbrain `query {}` call returning an average of 7.5 rows against a 40-turn interactive file-search agent
(`list_dir`, `grep`, `read_file`). Matching both sides on the exact same 40-turn agent loop (`AGENT_ARM_PARITY`) tests
whether the gap came from single-shot retrieval or from gbrain's index and tools themselves.

## Public lesson

- **If the 40-turn gbrain agent closes the gap or beats `baseline-file-agent`:** "We learned that giving a frontier
  agent gbrain's interactive search, recall and page-reading tools closes (or overturns) the BEAM-10M gap that passive
  single-shot `query {}` retrieval lost to a `grep` file agent. You should wire gbrain's interactive tools into your
  agent loop rather than injecting one-shot `query` context on multi-million-token chat logs."
- **If the 40-turn gbrain agent stays behind `baseline-file-agent` or cannot be separated from single-shot retrieval:**
  "We learned that even with 40 interactive tool turns, `recall` and `GBRAIN_F6=1` fact extraction, gbrain still trails
  a plain `list_dir`/`grep`/`read_file` agent on 10-million-token chat logs (or adds too little to resolve on 10
  conversations). You should keep a plain file-search agent as your default baseline on very long chat histories until
  gbrain fixes the retrieval and synthesis failure modes this run surfaces."

## Evidence class

**Held-out confirmation** on sealed BEAM-10M `S1` (`eval/decisions/splits/beam-10m.json`, exposure `E0`: never used to
tune gbrain) for the primary Opus 5.5 paired comparison against frozen S1 `baseline-file-agent`, paired with
cross-build comparisons against frozen S1 single-shot `bn10-newest` (`v0.60.748.0`) and new-model descriptive rows for
`gemini-4-neon`, `gpt-6.2-sol`, and `particle-1`.

Public BEAM-1M dev conversation `1m-16` (`S2b-ingest`, exposure `E2`) is used solely for Stage-0 mechanical smoke
verification, R111 per-arm pilots, and R138 blind judge calibration, never for confirmatory BEAM-10M claims.

## Build and data

- **gbrain release pinned for launch (R100):** `v0.60.793.0`, commit `e463caf114003cae24ad9570b7064a32a6934c31`,
  installed `node_modules/gbrain` deterministic package content SHA-256
  `221a4a41a3b76ecb0bf508a1702293331c3d4516a2f955c198b0c80883464ff9` (newest tag on `garrytan/gbrain` `master` checked
  via `git ls-remote --tags` on 2026-12-01). Tags are checked once more immediately before the first counted S1 shard
  starts; if a newer master tag exists then, moving to it requires a dated amendment, manifest re-pin and passing
  `1m-16` pilot. Once the first counted S1 shard starts, the gbrain build freezes for both counted cells
  (`s1.gbrain-defaults.bn10-agent` and `s1.gbrain-defaults.bn10-agent-particle`).
- **gbrain-evals harness:** Phase 1 40-turn in-process `GbrainAgentSystem` + metering-proxy + `GBRAIN_F6=1` + `recall`
  wiring landed in `#711` (`ea315b85fef5`), `v0.60.793.0` repo pin in `#712` (`93423af9303e`), and the `BN10-agent`
  manifest pin alignment to `v0.60.793.0` lands on `main` before launch. The exact runner commit SHA and campaign
  manifest hash (verified on and off the custody host) are recorded in Amendment A1 (Freeze) before the first counted S1
  shard starts.
- **Confirmatory dataset (`S1`):** `eval/decisions/splits/beam-10m.json` (salt `gbrain-evals-heldout-split-v1`), 10
  sealed BEAM-10M conversations (`10m-1` through `10m-10`, about 110M tokens and 70,000 messages total), 200 raw
  questions, **199 scheduled confirmatory questions** after the existing preregistered exclusion of `10m-1:abstention:0`
  (exposed 2026-10-06; kept out of confirmatory denominators).
- **Public pilot and calibration dataset (`S2b-ingest` / BEAM-1M dev):** `eval/decisions/splits/beam-1m.json` (dev
  conversations only, led by `1m-16`, 928 sessions / 926,773 cl100k tokens, stratified 10-question pilot selection with
  seed `q1-ingest-probe`, plus additional public BEAM-1M dev conversations as needed to supply 130 rubric items per
  judge for R138 calibration).

### Prior Stage-0 mechanical smoke (R139, already passed)

Before this preregistration was written, the Phase 1 harness (`#711`) completed live Stage-0 verification on public
`1m-16` (`bn10-agent-stage0` and confirmation `bn10-agent-stage0-f6fix`, zero `particle-1` calls, all Ubicloud VMs
destroyed):

- The first Stage-0 pass caught a real F6 conversation-page formatting bug (`bold-name-no-time` vs `shim.py`'s
  `imessage-slack` format skipping 574 of 928 sessions, 61.9%), which was fixed in `#711`.
- The live confirmation pass (`bn10-agent-stage0-f6fix`) passed every mechanical check: `f6_build.ok = true` with
  **928 of 928** `1m-16` pages processed, 0 skipped, 0 failed, and **4,726 facts** inserted in one pass; **100% unforced
  gbrain tool activation** across `claude-opus-5-5`, `gpt-6.2-sol`, and `gemini-4-neon` (17 of 17 scored answers, 104
  tool calls, 0 failed calls; the 18th answer cleanly stopped fail-closed on the smoke ledger limit).
- **Target-set baseline ceiling (R139 `<75%`):** On the sealed target set `S1`, published `baseline-file-agent` sits at
  **67.2%** (three-reader Q1 mean on 199/199, 95% interval `64.0%` to `70.7%`; `67.4%` on Opus 5.5 frontier view;
  `71.3%` on Opus 5.5 bridge view), well below the 75% ceiling.

## Arms

Both agent arms share the exact same Cat 40 execution loop (`AGENT_ARM_PARITY` in
`eval/runner/systems/gbrain-agent.ts` and `eval/runner/systems/file-agent.ts`): `max_turns = 40`, reasoning effort
`medium`, `max_tool_chars = null` (untruncated tool results), prose `submit_answer`, output token limits of 8,192
(Anthropic) and 16,000 (OpenAI, Gemini, Particle), user turn format `Current Date: <query time>\nQuestion: <question>`,
and metering-proxy containment failing closed on any out-of-proxy URL. They differ only in the tools exposed and the
system prompt naming them.

### 1. `whole-agent` (frontier cell `s1.gbrain-defaults.bn10-agent`, block `BN10-agent`)

- **System:** In-process `GbrainAgentSystem` on gbrain `v0.60.793.0` (`e463caf11400`), 10 S1 shards (one conversation
  per shard). Every shard verifies `GBRAIN_SHA`, installed version `0.60.793.0`, and `GBRAIN_PACKAGE_SHA256` before
  ingest and refuses on any mismatch.
- **Brain build:** One conversation page per session (`chat/<id>`, ISO event date, `imessage-slack` speaker-turn
  formatting), `facts.default_visibility = 'world'`, `GBRAIN_F6=1` conversation fact extraction
  (`runExtractConversationFactsCore` using gbrain's shipped default utility model `anthropic:claude-haiku-5-5` under
  `GBRAIN_F6_EXTRACT_CAP_USD`), `repair safe-chunks`, fact index, and gbrain's shipped default embedder
  (`voyage:voyage-4`) and reranker (`voyage:rerank-3-lite`). Any non-budget `f6_build.ok !== true` halts the shard
  fail-closed before answers or judges run. No long-lived idle server runs, so idle upkeep cannot mutate the brain
  mid-shard.
- **Tools (`GBRAIN_AGENT_F6_TOOLS`):** `query` (defaulting `token_budget: 5500` when the caller omits `token_budget` so
  `search.query_facts_block` activates, while honoring any explicit `token_budget`), `search`, `get_page`, and `recall`,
  dispatched in-process through gbrain's MCP `buildToolDefs` / `dispatchToolCall` with `takes` holders `world`.
- **System prompt:** `GBRAIN_AGENT_F6_SYSTEM` (SHA-256
  `2de2d94b6d0a0ede7977841663c562153ab12ecfe456e0f0eb184be006250c60`).
- **Readers (frontier, zero `PARTICLE_API_KEY` on cell or VM):**
  - `anthropic:claude-opus-5-5` (effort `medium`, max output 8,192)
  - `openai:gpt-6.2-sol` (effort `medium`, max output 16,000)
  - `gemini:gemini-4-neon` (effort `medium`, max output 16,000)

### 2. `whole-agent-particle` (isolated cell `s1.gbrain-defaults.bn10-agent-particle`, block `BN10-agent-particle`)

- **System:** Identical `GbrainAgentSystem` (`v0.60.793.0`, `GBRAIN_F6=1`, same four tools, same prompt SHA-256
  `2de2d94b6d0a0ede7977841663c562153ab12ecfe456e0f0eb184be006250c60`, same 40-turn loop, 10 S1 shards).
- **Isolation:** Kept in its own cell and block so frontier units never carry `PARTICLE_API_KEY` and `particle-1` runs
  strictly inside a crew-granted paid Particle window (`--paid-window`).
- **Reader:** `particle:particle-1` (effort `medium`, max output 16,000).
- **Brain-build reuse rule:** Each S1 conversation's `v0.60.793.0` brain build is identical for `whole-agent` and
  `whole-agent-particle`. If `whole-agent-particle` reads a verified, read-only byte snapshot of the `v0.60.793.0` brain
  built by `whole-agent` for the same conversation (to avoid redundant fact-extraction calls), Amendment A1 (or a
  pre-Particle dated amendment) records the snapshot hash verification procedure before launch, and shared brain-build
  cost is still reported once beside the first table; otherwise each shard builds the identical `v0.60.793.0` brain under
  its own ledger.

### 3. `baseline-file-agent` (comparator, frozen S1 `s1.baseline-file-agent.baseline.whole-agent`)

- **System:** 40-turn `FileAgentSystem` (`list_dir`, `grep`, `read_file` over dated `YYYY/MM/DD/<id>.md` Markdown
  files; prompt `FILE_AGENT_SYSTEM`, SHA-256 `2144502121e3f949d3b867439e4dd29af0ad8d8253718bae48d760607c713920`).
- **Frozen on S1 (not re-run for Opus 5.5):** `baseline-file-agent` reads only raw Markdown files with zero gbrain
  dependency, so no gbrain release changes its answers. Its frozen S1 `claude-opus-5-5` answers (199/199 scheduled, 6
  `context_overflow` product failures scored 0) were published in Q1 (`71.3%` bridge `gpt-4.1-mini`; three-reader Q1 mean
  `67.2%`, 95% interval `64.0%` to `70.7%`) and re-judged in `bn10-newest` (`67.4%` frontier `gpt-6.1-sol`).
- **Same-judge custody alignment:** Before computing the primary paired contrast, those 199 frozen S1 `claude-opus-5-5`
  `baseline-file-agent` answers are re-judged in custody by `openai:gpt-6.2-astra` at `PER_READER_JUDGE_SETTINGS`
  (medium effort, 8,000 max output tokens) so both arms of the primary pair share the identical current-generation
  frontier judge and settings.

### Frozen single-shot `BN10` reference rows (secondary cross-build comparison)

To separate the impact of moving from single-shot retrieval to the 40-turn agent loop, we also compare against the
frozen single-shot `bn10-newest` S1 rows measured on `v0.60.748.0`
([results](2026-11-19-beam10m-newest/results/README.md)):

- `whole` (bare `query {}`, 7.5 avg rows): Opus 5.5 `55.2%` frontier / `57.4%` bridge, GPT-6.2 Sol `46.7%` / `56.2%`,
  `particle-1` `49.9%` / `55.6%`.
- `P` (8,000-token packed): Opus 5.5 `59.1%` / `60.7%`, GPT-6.2 Sol `54.8%` / `58.8%`, `particle-1` `53.6%` / `55.8%`.

For exact same-judge pairing, stored `bn10-newest` Opus 5.5 `whole` (and `P`) answers are re-judged in custody by
`openai:gpt-6.2-astra` and stored `bn10-newest` `particle-1` `whole` (and `P`) answers are re-judged in custody by
`anthropic:claude-opus-5-5` at `PER_READER_JUDGE_SETTINGS`. Stored `bn10-newest` `gpt-6.2-sol` answers were already
judged by `anthropic:claude-opus-5-5` at the identical `PER_READER_JUDGE_SETTINGS` and are reused directly.

### What is same-S1 paired vs cross-build vs new-model descriptive

| Comparison | Readers | Judge alignment | Evidence label |
|---|---|---|---|
| `whole-agent` (`v0.60.793.0`) vs frozen `baseline-file-agent` | `claude-opus-5-5` | Identical `openai:gpt-6.2-astra` (re-judged in custody) | **Primary confirmatory** (same S1, same reader, same judge) |
| `whole-agent` / `whole-agent-particle` (`v0.60.793.0`) vs frozen `bn10-newest` `whole` and `P` (`v0.60.748.0`) | `claude-opus-5-5`, `gpt-6.2-sol`, `particle-1` | Identical per-reader frontier judge (`gpt-6.2-astra` on Opus; `claude-opus-5-5` on Sol and `particle-1`) | **Same-S1 paired, cross-build** (bundles 40-turn agent + 45-release delta & clean F6 ingest) |
| `whole-agent` (`v0.60.793.0`) on `gemini-4-neon` | `gemini-4-neon` | `openai:gpt-6.2-astra` (no prior S1 `gemini-4-neon` baseline exists) | **New-model descriptive** |
| `whole-agent` on `gpt-6.2-sol` and `whole-agent-particle` on `particle-1` vs Q1 `baseline-file-agent` | `gpt-6.2-sol`, `particle-1` vs Q1's `gpt-6.1-sol` / `claude-sonnet-5-5` | Different readers; never subtracted as paired | **Descriptive standalone rows** |
| Multi-reader means (3-frontier mean, 4-reader mean) | Opus + Sol + Neon (+ `particle-1`) | Frontier per-reader judges | **Descriptive summary** (never subtracted directly from Q1's 67.2% 3-reader mean) |

## Judges and amended R138 calibration

### Primary cross-family frontier judges (`BN10_AGENT_JUDGES`)

No model judges its own provider family's counted rows, no Google model judges `gemini-4-neon`, `particle-1` never
judges any counted row, and neither `gpt-4o` nor `gpt-4o-mini` is used in any role. All primary frontier judgments run
at `PER_READER_JUDGE_SETTINGS` (`effort: "medium"`, `max_tokens: 8000`) under BEAM's rubric instrument.

| Reader under test | Primary gating judge | Optional historical bridge (non-gating) |
|---|---|---|
| `anthropic:claude-opus-5-5` | `openai:gpt-6.2-astra` | `openai:gpt-4.1-mini` |
| `openai:gpt-6.2-sol` | `anthropic:claude-opus-5-5` | `openai:gpt-4.1-mini` (descriptive bridge only; same provider family as Sol so never gating) |
| `gemini:gemini-4-neon` | `openai:gpt-6.2-astra` | `openai:gpt-4.1-mini` |
| `particle:particle-1` | `anthropic:claude-opus-5-5` | `openai:gpt-4.1-mini` |

- **`openai:gpt-4.1-mini` (optional bridge only):** Allowed solely as a secondary historical link to earlier Q1 / F6 /
  `bn10-newest` bridge rows (carrying OpenAI's announced 2027-01-14 retirement caveat). It never decides any primary or
  secondary confirmatory verdict.

### Amended R138 blind model-panel calibration (before any counted S1 cell)

Before any counted S1 shard runs, both primary gating judges (`openai:gpt-6.2-astra` and `anthropic:claude-opus-5-5`)
must pass an amended R78/R131/R138 blind model-panel check (`eval/runner/stats/panel.ts`, following
`eval/runner/ontology-sql/beam-judge-check.ts`) on **public BEAM-1M dev outputs only** (so zero sealed S1 text leaves
custody or enters Capy transcripts):

1. **Sample and oversampling buffer:** Draw **130 BEAM rubric items per judge** (a 30% buffer above the 100-item floor)
   from public BEAM-1M dev answers across `whole-agent`, `whole-agent-particle`, and `baseline-file-agent` (stratified
   by arm and judge score class `1.0` / `0.5` / `0.0` with a floor of 15 per class where available, rotated across arms
   and readers so per-arm error rates are read separately, never pooled).
2. **Seated panel and R138 4th-family seating (`minFamilies: 3`):** Base roster is `gemini:gemini-4-neon` (Google),
   `gemini:gemini-4-carbon` (Google), `openai:gpt-6.2-astra` (OpenAI), and `anthropic:claude-opus-5-5` (Anthropic),
   excluding the judge's own provider family. Because excluding the judge's family leaves 2 families in the base roster
   for both judges, R138 seats the independent 4th family **`xai:grok-4.7`** at weight `1.0`:
   - Checking `openai:gpt-6.2-astra` (excludes OpenAI): Google `1.0` (`gemini-4-neon` `0.5` + `gemini-4-carbon` `0.5`),
     Anthropic `1.0` (`claude-opus-5-5`), xAI `1.0` (`grok-4.7`) — 3 distinct families. Because each family carries 1.0
     of 3.0 weight, no single family (including Google) can decide any calibration item alone, and no Google model ever
     grades `gemini-4-neon`'s counted S1 rows.
   - Checking `anthropic:claude-opus-5-5` (excludes Anthropic): Google `1.0` (`gemini-4-neon` `0.5` + `gemini-4-carbon`
     `0.5`), OpenAI `1.0` (`gpt-6.2-astra`), xAI `1.0` (`grok-4.7`) — 3 distinct families.
3. **Blind voting and family weighting (R138):** Every voter sees only the question, reference/rubric criterion, and
   answer text (never the judge's verdict, arm, or answering model) in its own seeded order, replying with strict JSON
   `{"label": "...", "reason": "..."}` (one blind format-only re-ask permitted for prose-wrapped JSON, logged verbatim).
   Each active provider family carries weight `1.0` (`0.5` each for Neon and Carbon). An item's label requires strictly
   more than 50% of active family weight (failed votes stay in the denominator); ties, splits without a strict family
   majority, or majority `cant_tell` become `cant_tell`.
4. **Pass gates (per judge, fail-closed):**
   - At least **100 decided items** with both a panel majority label and a judge verdict.
   - **`cant_tell` drop rate at most 15.0%** (calibration FAILS if `> 15%` of drawn items drop as `cant_tell`).
   - **Cohen's `kappa >= 0.60`** against the family-weighted panel majority (checked on binary pass `>= 0.5` vs `0` and
     reported beside 3-class agreement, with false-pass and false-fail rates read separately **per arm** and per reader,
     `read_per_arm: true`).
   - At most `1%` failed votes per voter and at most `1%` judge output-limit truncations.
5. **Disclosure and stop rule:** Every results table citing this check carries the exact disclosure **"checked by a
   model panel, not people."** If either primary judge fails calibration, zero counted S1 shards launch until the judge
   prompt or judge model is repaired and passes calibration under a dated amendment.

## Metric and denominator

- **Primary metric:** BEAM rubric-averaged score per question (`0`, `0.5`, or `1` per rubric item, averaged per question
  and multiplied by `100` to percentage points).
- **Denominator:** All **199 scheduled confirmatory questions** across the 10 S1 conversations (`10m-1:abstention:0`
  excluded).
- **Analysis and cluster unit:** Paired question-level differences clustered by **conversation** (10 clusters), because
  all 19–20 questions within a conversation share one 10M-token history and brain build.
- **Errors and completeness:** Product failures (`turn_cap`, `context_overflow`, `retrieval_error`, `unsupported`) score
  `0` and stay in the denominator. Harness failures (`reader_error`, `judge_error`, `harness_invalid`, `budget_not_run`,
  missing row) drop that question from the pair, are tallied by reason, and are bounded with best-case/worst-case
  sensitivity bounds. Provider safety-filter stops are tallied on their own line separate from model failures (R95). A
  confirmatory claim requires at least **9 of 10 conversations** and at least **95% of scheduled questions** scored on
  both sides of the pair.
- **First table and cost per correct answer (AGENTS.md / CLAUDE.md):** The results page's first table leads with
  `claude-opus-5-5` and `particle-1` (followed immediately by `gpt-6.2-sol` and `gemini-4-neon`), showing score, 95%
  conversation-cluster interval, questions scored, answers scoring `>= 0.5`, and **cost per correct answer** (the
  reader's own list-price proxy dollars plus its gbrain tool-call dollars divided by answers scoring `>= 0.5`, excluding
  judge dollars; shared brain-build cost per conversation and per scheduled question is reported separately beside the
  table).
- **Supported-subset sensitivity (descriptive):** Because [BEAM item support](2026-11-10-beam-item-support.md) found
  52.2% of cited BEAM-10M questions had reference answers flagged as unsupported by at least one validator (leaving 86
  validator-supported questions), the results report also shows a descriptive sensitivity row restricted to those 86
  questions alongside the full 199-question confirmatory result.

## Decision rule

- **Primary confirmatory contrast:** `whole-agent` (`v0.60.793.0`) minus frozen `baseline-file-agent`, paired on
  `claude-opus-5-5` across the 199 S1 questions, judged by `openai:gpt-6.2-astra` at `PER_READER_JUDGE_SETTINGS`. Because
  there is one primary confirmatory contrast, no multiple-comparison penalty applies to it; all cross-build single-shot
  comparisons and per-reader/per-ability breakdowns are secondary or descriptive (with Holm adjustment reported across
  the three cross-build single-shot `whole` comparisons on Opus, Sol, and `particle-1` if summarized jointly).
- **Interval:** Conversation-cluster paired bootstrap, **10,000 resamples**, fixed seed `beam10m-agent-20261201`. At the
  final look (`t = 1.0`), the percentile interval uses the O'Brien-Fleming final critical value `z_final = 1.98` (two-sided
  `95.2%` interval, spending total `alpha <= 0.05` after the half-N look).
- **Pre-stated minimum detectable difference (MDD):** Using S1's observed conversation-clustered paired standard error
  between gbrain `whole` and `baseline-file-agent` on Opus 5.5 (`SE = 3.18` percentage points in
  [report.json](2026-11-19-beam10m-newest/results/report.json)), at 80% power and `z_final = 1.98` (`z_final + z_0.80 =
  2.82`):
  - **Pre-stated MDD:** **`9.0` percentage points** (`2.82 × 3.18`; matching `bn10-newest`'s frozen `9.3` pp frontier
    SDD, and `10.0` pp under a conservative `df = 9` Student-`t` approximation).
  - The gap this experiment tests closing is `12.2` pp (`55.2%` single-shot `whole` vs `67.4%` `baseline-file-agent`),
    which exceeds the `9.0`–`10.0` pp MDD. Any measured difference smaller than `9.0`–`10.0` pp whose interval includes
    `0` is reported plainly as smaller than 10 conversations were sized to resolve — never as proof of equivalence or a
    ranking against the broader field.

## What each outcome changes

| If it wins (overturns `baseline-file-agent`) | If it closes the gap to parity | If it stays behind or fails to beat single-shot | If inconclusive or stopped for futility |
|---|---|---|---|
| `whole-agent` minus `baseline-file-agent` (Opus 5.5) has its final 95.2% interval wholly above `0`: BEAM-10M leaves `README.md`'s "where gbrain loses" bullet and moves into the main results as a win for gbrain's 40-turn agent tools at `v0.60.793.0` (keeping the single-shot `55.2%` row labelled separately as passive one-shot retrieval). | The primary interval includes `0` **and** `whole-agent` beats frozen single-shot `bn10-newest` `whole` on Opus 5.5 with its interval wholly above `0`: BEAM-10M leaves "where gbrain loses" for parity ("could not tell apart at this sample size," naming the `9.0`–`9.3` pp MDD), `README.md` recommends interactive agent tools over single-shot `query {}` on long chats, and shows cost per correct answer beside accuracy. | The primary interval lies wholly below `0` (still behind `baseline-file-agent`) **or** fails to beat single-shot `whole`: BEAM-10M stays in `README.md`'s "where gbrain loses" section with the new 40-turn agent numbers and interval; run one R48/R61 "Why null / why behind?" cycle over aggregate tool usage, turn caps, `get_page` coverage, and per-ability deltas ending in a `KEEP`, `FIX-METHOD`, or `CUT-CANDIDATE` verdict. | The primary interval includes `0` without beating single-shot `whole`, or the run stops at the half-N futility bound: publish the interval and stop provenance plainly with no gap-closing claim, keep BEAM-10M's current caveat in `README.md`, and complete one R48/R61 diagnostic cycle before spending more on BEAM-10M agent runs. |

## Pilot per arm (R111)

Every arm runs a pilot on at most a tenth (`<= 0.1`) of that arm's planned budget before counted S1 shards launch,
verifying three gates on that arm's own outputs: (a) the part under test ran, (b) the judge passed R138 calibration
read per arm, and (c) tasks supplied cleanly at the planned rate. Before committing counted S1 spend, we also verify
that the pre-stated S1 MDD (`9.0`–`10.0` pp) can resolve the `12.2` pp decision effect and the upper end of the pilot
effect's interval.

- **`whole-agent`:** Run `s2b-ingest.gbrain-defaults.bn10-agent` (public BEAM-1M dev conversation `1m-16`, 10 stratified
  questions) at pinned `v0.60.793.0` (`e463caf11400`). Must pass `f6_build.ok = true` (928/928 pages parsed, `>0`
  facts), `>= 50%` unforced gbrain tool activation per frontier reader (Opus 5.5, GPT-6.2 Sol, Gemini 4 Neon), R138
  blind-panel calibration for both `gpt-6.2-astra` and `claude-opus-5-5` read on this arm's outputs, and clean
  completion with zero unbudgeted retries or rate-limit stops.
- **`whole-agent-particle`:** Run a 10-question `1m-16` pilot for `particle-1` on `v0.60.793.0` inside its own
  crew-granted paid Particle window. Must pass `>= 50%` unforced gbrain tool activation, `claude-opus-5-5` R138
  calibration read on `particle-1`'s own outputs, and clean completion with zero unbudgeted retries or unapproved
  Particle calls. An arm that fails its pilot is repaired or left out and reported as left out.
- **`baseline-file-agent`:** Because S1 `baseline-file-agent` answers are frozen and not re-run, its pilot verifies (1)
  `s2b-ingest.baseline-file-agent.baseline` on `1m-16` (10 questions, already exercised in Stage-0 for mechanical
  parity) supplies public outputs for `gpt-6.2-astra`'s per-arm R138 calibration, and (2) custody hash verification of
  the stored S1 Opus `s1.baseline-file-agent.baseline.whole-agent` receipts and a small custody re-judge dry check
  succeed cleanly before re-judging all 199 stored answers.

## Interim look (R113)

This campaign sits in the `over-500` paid tier, so it preregisters **exactly one interim look at half the S1 units (5
of 10 conversations)** in a fixed, pre-registered deterministic shard order computed from
`sha256("beam10m-agent-order-20261201:" + conversation_id)` ascending:

- **Half 1 (first 5 conversations — 99 confirmatory questions, `49.75%` of 199):**
  1. `10m-9` (`389cc8a8d711`, 20 questions)
  2. `10m-1` (`4967c952a5a8`, 19 confirmatory questions; `10m-1:abstention:0` excluded)
  3. `10m-5` (`524e40260009`, 20 questions)
  4. `10m-10` (`8afd58a8c734`, 20 questions)
  5. `10m-7` (`963fcf79c91d`, 20 questions)
- **Half 2 (remaining 5 conversations — 100 confirmatory questions, `50.25%` of 199):**
  6. `10m-3` (`9c568b34e331`, 20 questions)
  7. `10m-4` (`d7fb33cfde0c`, 20 questions)
  8. `10m-6` (`e47a62b672e1`, 20 questions)
  9. `10m-8` (`f7f010afc6a7`, 20 questions)
  10. `10m-2` (`faa3fd391905`, 20 questions)

### Stopping rules at the 5-conversation look (`t = 0.5`, `alpha = 0.05` two-sided, O'Brien-Fleming)

1. **Efficacy / decisive-loss stop (O'Brien-Fleming `t = 0.5`):** Stop after Half 1 if the primary Opus-paired delta
   (`whole-agent` minus frozen `baseline-file-agent`, judged by `gpt-6.2-astra`) reaches **`|z_1| >= 2.963`** (two-sided
   `alpha_1 = 0.00305`, using conversation-clustered SE across the 5 completed conversations; a zero cluster SE takes no
   early stop) **and** the paired `99.7%` conversation-cluster bootstrap interval excludes `0`. If stopped early, report
   the Half-1 estimate plainly as an early stop on 5 of 10 conversations.
2. **Futility stop:** Stop the remaining 5 shards of `whole-agent` (and hold `whole-agent-particle` unless the Captain
   approves a diagnostic-only run) if at Half 1 **any** of the following hold:
   - The primary Opus-paired delta has point estimate **`<= −10.0` percentage points** AND its 95% cluster-bootstrap
     upper bound lies below `0` (at S1's empirical `SE_half ≈ 4.50` pp, leaving `< 10%` conditional power to overturn
     `baseline-file-agent` at `z_final >= 1.98` even under a `+12.2` pp true effect, and `< 2%` conditional chance of a
     non-negative final point estimate under a null effect); OR
   - Unforced gbrain tool activation on `claude-opus-5-5` across the 5 completed conversations falls below **`50%`**; OR
   - More than **1 of the 5** conversations fails `f6_build.ok = true` or suffers an unrecoverable harness failure,
     making the `9/10` completeness requirement unattainable.
3. **Isolated `whole-agent-particle` half-N look:** Scheduled after the frontier wave passes Half 1 (in its own paid
   Particle window) using the identical Half 1 / Half 2 conversation order; stops for futility after Half 1 if
   `particle-1` unforced tool activation falls below `50%` or `particle-1` trails frozen single-shot `bn10-newest`
   `particle-1` `whole` (re-judged by `claude-opus-5-5`) with its 95% cluster-bootstrap upper bound below `0`.
4. **No other peeks:** Outside this one Half-1 look, operators inspect only shard completion, `f6_build.ok`, tool-call
   activation counts, error/truncation counts, and ledger usage — never accuracy or arm deltas.

## Custody, exposure, and provider data use

S1 lives inside the held-out custody directory on its custody host and follows the seven custody conditions established
for [BEAM-10M newest](2026-11-19-beam10m-newest-preregistration.md#custody-and-exposure):

1. Sealed S1 text stays inside custody (plus hash-checked single-conversation copies on ephemeral Ubicloud shard VMs
   outside the git checkout, deleted and destroyed on teardown with `ubi-runner.sh list --mine` verified empty). Zero
   sealed text and zero per-question S1 rows enter Capy drives, transcripts, pull requests, or messages; only aggregates
   leave custody.
2. Every S1 conversation file is verified byte-for-byte against recorded custody hashes before launch.
3. Every gbrain instance runs inside its shard's isolated `GBRAIN_HOME`, never opening any host brain.
4. Every step on the custody host runs non-interactively; `bun run eval:scoreboard doctor --for sealed` passes before
   launch and after teardown.
5. Every model, embedding, and rerank call passes through the metering proxy and an open SQLite budget ledger under a
   granted paid window; dollar totals and caps stay in `GST-4551` and the private spend ledger, never in this file
   (R79).

| Provider | Receives sealed S1 text for | Data-use status |
|---|---|---|
| Anthropic | `claude-opus-5-5` reads, `claude-opus-5-5` judging of Sol & `particle-1`, gbrain `claude-haiku-5-5` F6 extraction & expansion | No training on API data by default |
| OpenAI | `gpt-6.2-sol` reads, `gpt-6.2-astra` judging (and custody re-judging of frozen Opus answers), optional `gpt-4.1-mini` bridge | No training on API data by default |
| Google (Gemini API) | `gemini-4-neon` reads in `whole-agent` | Paid API tier (no training on paid API data; verified before sending S1 text) |
| Particle | `particle-1` reads in isolated `whole-agent-particle` cell only | Zero data retention |
| Voyage | gbrain `voyage:voyage-4` embeddings & `voyage:rerank-3-lite` reranking | Verified opt-out org key (2026-11-03 opt-out) checked before any S1 shard runs |
| xAI (`grok-4.7`) and `gemini-4-carbon` | **None** (public BEAM-1M dev R138 calibration panel only) | Never receive sealed S1 text |

## Known limitations

- **Small cluster count (10 conversations):** 10 conversations detect differences of about `9.0`–`10.0` pp and cannot
  rank gbrain against the broader field of memory servers.
- **Cross-build single-shot comparison:** Comparing `v0.60.793.0` `whole-agent` against frozen `v0.60.748.0`
  single-shot `bn10-newest` bundles the 40-turn interactive agent harness with 45 releases of gbrain changes and clean F6
  ingest (avoiding the 3 degraded-ingest conversations seen in `bn10-newest`). It is reported plainly as cross-build.
- **No same-reader S1 file-agent baseline for `gemini-4-neon`, `gpt-6.2-sol`, or `particle-1`:** Only
  `claude-opus-5-5` has frozen S1 `baseline-file-agent` answers. The other three readers' S1 agent rows are standalone
  descriptive measurements (with same-reader cross-build single-shot pairs for Sol and `particle-1`).
- **BEAM-10M reference-answer support noise:** About half (52.2%) of cited BEAM-10M questions had reference answers
  flagged as unsupported by at least one validator ([BEAM item support](2026-11-10-beam-item-support.md)). The results
  page reports the validator-supported 86-question subset descriptively beside the 199-question confirmatory denominator.
- **OpenAI bridge judge retirement:** `gpt-4.1-mini` is scheduled for retirement on 2027-01-14; it is strictly optional
  and non-gating here.

## Freeze (recorded in Amendment A1 before the first counted S1 shard)

- Confirmed gbrain release tag, commit SHA, and `package_sha256` (expected `v0.60.793.0`, `e463caf11400`).
- Runner commit SHA and campaign manifest hash computed on and off the custody host.
- R111 `1m-16` pilot pass receipts for `whole-agent`, `whole-agent-particle`, and `baseline-file-agent`, including the
  pilot-to-MDD check.
- R138 blind model-panel calibration receipts for `openai:gpt-6.2-astra` and `anthropic:claude-opus-5-5` (decided count,
  `cant_tell` drop share, `kappa`, and per-arm error breakdown).
- Custody re-judge aggregates for frozen S1 Opus `baseline-file-agent` and `bn10-newest` rows.

## Amendments

None yet.

## Disclosures

- gbrain is Garry Tan's own project.
- Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.
- Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

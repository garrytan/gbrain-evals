# Changing facts: file search reached the ceiling before the first held-out week

- **Status:** Completed (stopped before week 1 on ceiling rule; converted to 8-section research-first format on 2026-12-14 without changing any benchmark numbers)
- **Study ID:** `gbrain-evals-2026-11-23-weekly-outcome-line` ([registry](preregistrations.d/weekly-outcome-line.json): `weekly-outcome-line`). Public pilots ran November 24 to 26, 2026. Results: #652 (`1f22c52a7`); audit: #660 (`61cada078`).
- **Plan:** [Preregistration](2026-11-23-weekly-outcome-line-preregistration.md), frozen 2026-11-23 at `e513a95e411de4db17c11201baa5f474e453cc44` (#601).
  [Amendment 1](2026-11-23-weekly-outcome-line-preregistration.md#amendment-1-2026-11-25-questions-that-describe-their-subject-at-200000-tokens-before-week-1),
  frozen 2026-11-25 at `ccdc5eb3fd83ec1c567c54babc4fb40ba96287ee` (#650). Subsequent fixes and stage 2 plan:
  `1b144674df536daa4d6feaa8b18c54f6bfcabfc2`, `e4e4f762101a7c9e5257f649444efcc9c7e079c5`, `910f3915654dc24480c77b21b9a140762ddd9add`.
- **Systems:** grep agent (`baseline-file-agent`), gbrain (`rs1-stable`), extract-first server (`ext-extract-first`), and memory-bank server (`ext-memory-bank`).
- **gbrain builds:** 200k `v0.60.768.0` (`528595df98b0277640673455d8640e8887a6d1e9`); 1M `v0.60.769.0` (`38831bb696139024923e9bc43e3da0d7993951e9`); alias stage 2 `v0.60.774.0` (`e8791f54e6b12cfa307363c3414b5bfe43db0b8a`).
- **Readers and judges:** `openai:gpt-6-astra` judged `anthropic:claude-opus-5-5` (Opus 5.5); Opus 5.5 judged `particle:particle-1`. Neither judge completed calibration on these answers.
- **Responsible for the study:** Garry Tan / `garrytan/gbrain-evals`. Research prose revised from frozen public evidence with `openai/gpt-6.3-astra`; all numbers, citations, limits, and offline reproduction commands independently verified by a non-author (`google/gemini-4-neon`) on 2026-12-14.

Settled call: the weekly held-out line stops before week 1. No counted week runs, gbrain is not ranked against a grep
agent on held-out worlds, and the long and alias development worlds stay public so anyone can reproduce these pilots.

## 1. Abstract and Plain-Language Takeaways

- **We learned** Opus with `grep`+`read` answered 190/192 named-subject questions at 200k tokens and 192/192 at 1M.
  **You should** measure file search first when a question names the person or company whose facts changed.
- **We learned** the same agent answered 151/158 questions about subjects described by ordinary aliases.
  **You should** keep those questions separate from spelling changes. The misspellings failed a human fairness check.

**Question.** Can a memory index help an agent find the current or past value of a changing fact when the agent
can already search dated chats? We tested whether a weekly held-out comparison would have room to detect a gain.

**Design.** We gave a file-search agent three synthetic histories per condition: named subjects at 200k and 1M
tokens, then described subjects at about 185,000 tokens. On one named history per length, we also tested gbrain and
two memory servers with Opus reading a single retrieved context.

**Results.** Opus with file search scored 190/192 and 192/192 on named subjects at $0.0241 and $0.0344 per correct
answer in agent calls. On the shared histories it scored 63/64 and 64/64; gbrain scored 63/64 on each. Opus
file search scored 151/158 on plain aliases but 22/34 on one-letter misspellings. Both human labellers identified
the same entity on only 1/20 sampled pairs. Neither judge had enough errors for calibration.

**Verdict.** No fair set cleared both conditions for proceeding. There is no held-out effect estimate, interval,
or evidence of equivalence. The memory systems were never tested on the 158 plain aliases.

## 2. Research Question and Context

**When does external memory beat alternatives?** Here the alternative is an agent that can search files, read
matches, and search again. The [original question](2026-11-23-weekly-outcome-line-preregistration.md#the-question)
was whether gbrain would beat that agent and two memory servers on unseen histories, separately for current and
past facts. The pilot first had to establish that the task left room for improvement.

Consider the published question, “Which city is Quayside Health's offsite in?” The agent must find the relevant
sessions and distinguish a correction from a repeat of an old value. [Amendment 1](2026-11-23-weekly-outcome-line-preregistration.md#amendment-1-2026-11-25-questions-that-describe-their-subject-at-200000-tokens-before-week-1)
added another step: identify a subject from a description such as “the former boss of the person who did the
calligraphy on our wedding invitations” before looking up the fact.

**Tasks and scale.** LongMemEval (Wu et al.), LoCoMo (Maharana et al.), and BEAM (Tavakoli et al.) study
memory across conversations and long histories. Here a generator determines which value is true and when it
changes. Unlike the long-context setting in *Lost in the Middle* (Liu et al.), the reader need not find an
answer in a single long prompt. The 1M figure describes the searchable history, not the input to each model call.

**What counts as an alternative.** BM25 ranks documents by lexical evidence (Robertson and Zaragoza).
This baseline instead lets a model choose literal or pattern searches and follow up. MemGPT (Packer et al.),
Zep (Rasmussen et al.), and Mem0 (Chhikara et al.) describe different ways to manage memory outside a model's
immediate context. They motivate the comparison; their published scores are not rows in it. Sutton's *The Bitter
Lesson* and Kumar's later essay on agent memory suggest a useful control: give the general-purpose agent time
to search before attributing an advantage to a specialized index. [References](#references) lists the sources.

**Related experiments.** [BG1](2026-11-15-changing-facts-battleground-results.md) and
[BG1-C](2026-11-19-changing-facts-confirmation-results.md) compared changing-fact systems without this grep agent.
On a different corpus, [BEAM-10M #567](2026-11-19-beam10m-newest/results/README.md) compared single-shot gbrain
with a 40-turn file agent. The later [interactive BEAM-10M #735](2026-12-01-beam10m-agent.md),
[Bitter Lesson #737](2026-12-02-bitter-lesson-memory.md), [Live Recall #750](2026-12-05-readme-refresh-v060806-live-recall.md),
and [BG1-C2 #781](2026-12-06-bg1-c2-v060809-results.md) varied the interface, naming, source material, or comparator.
Section 5 considers those differences separately from the pilot observations.

## 3. Methodology

### Tasks and public development worlds

A world is a synthetic chat history between a person and an assistant. The [generator](../../eval/generators/changing-facts-gen.ts)
sets the answers in a plan before any system sees the chats. Each world has 64 questions, eight of each kind:
updated value, correction, repeated stale value, conflicting reports, withdrawn plan, value as of a date,
knowledge as of a date, and history of a value. The reference date for all runs was 2026-11-22.

The named worlds used `changing-facts-gen@1` (200k target) and `changing-facts-gen@2` (1M target). In
`changing-facts-gen@3`, the question describes the subject by a property or relation. A different session
connects the description to the subject. The evidence uses a nickname, role, full name, or spelling variant.
The generator rejects distinctive words shared by the question and the planned lines holding the fact.
It exempts template words: in 8 of 192 questions a term like “offsite” could still isolate the evidence.
The rendered-text check also rejects leaked names and key phrases, not every individual word in a phrase.

These are counts from the [public development files](../../eval/data/changing-facts-v1/dev/worlds).
`worldTokens` counts each rendered turn's content with `cl100k_base`. The SHA-256 covers the complete
`world.json` file. The first world in each group supplied the initial pilot. The other two supplied additional
grep answers for the planned judge check.

| Public world | Sessions | Rendered tokens | `world.json` SHA-256 |
|---|---:|---:|---|
| `bg1-dev-01` | 154 | 178,393 | `84611e6d9a4e650fc5243842dd57276c3eac26a29bc8b4a7d9e0463f424216d1` |
| `bg1-dev-02` | 156 | 181,469 | `b6d9b8fe9bce57102c9843a8c75455e186aca804d9a5e1f947888aded68484e3` |
| `bg1-dev-03` | 157 | 182,251 | `9822852461e22a59fdbcd3df59a2e2fa16e875034cb6544c20f4c6dca73255c7` |
| `bg1-dev-long-01` | 759 | 900,575 | `525ec65255c08d9bea865fb79fc9da980ed76f60c4ee3229f415f5c12cde4b00` |
| `bg1-dev-long-02` | 724 | 886,056 | `7b7eb3bd31476f9c09197b5f9a274ca6d9924d372fc31fbf5af878cfeb64518f` |
| `bg1-dev-long-03` | 794 | 906,852 | `7287ce5bce76ab59b9508aef4719b271eec7ea62ff72a9567cdbf5c88e5c5a50` |
| `bg1-dev-alias-01` | 146 | 184,402 | `04d01519fcf6f76f236bfca332df6162cb1168365c5387d9e72c862da8eb4e18` |
| `bg1-dev-alias-02` | 154 | 183,173 | `b9f5b4a58ac9e1f09778265154a789f0131b3563a7408bd076a3599a121ef5b3` |
| `bg1-dev-alias-03` | 153 | 185,314 | `0c301fe7c16764c4b8516dcffebd06e0e28aa9f232e05fac98ab180133846567` |

### Systems, readers, and scoring

- **[Grep agent](../../eval/runner/systems/file-agent.ts).** Each reader acts as the agent. It can list folders,
  search dated Markdown files with `ripgrep 14.1.0`, and read files for up to 40 turns before submitting prose.
  It builds no index. Exhausting turns or context scores zero.
- **gbrain.** This memory system indexes the chats and extracts facts with name tags. We used `rs1-stable`,
  `query` with the facts block on, and a single 8,000-token context per question. Extraction used
  `claude-haiku-5-5`. The release changed between pilots as recorded above.
- **Memory servers.** The extract-first server (`common`, `gpt-4.1-mini` extraction) and memory-bank server
  (`recipe`, shipped `gpt-4o-mini` extraction) used the BG1-C bundles and the same 8,000-token reading limit.
  [Comparison systems](../comparison-systems.md) records upstream versions and protocols. The extraction
  models neither answered the questions nor judged the answers.

Readers used medium effort. The cross-family judges in the header evaluated each answer against the gold,
not in a preference contest between systems. The recount joins answers to `gating` judgments by `answer_id`;
only score 1 counts as right. An answer without that judgment counts as wrong. Each result is a single answer
per question and reader, not a repeated-trial reliability estimate.

The [judge check](../../eval/runner/weekly-line/judge-check.ts) required at least 100 labelled grep answers per
judge, at least 40% judged wrong, and Cohen's `kappa >= 0.6` (Cohen, 1960). The proposed labels came from the
answer key where decisive and `gemini-3.8-flash` otherwise. Labelling could start only with at least 40
judged-wrong answers **per judge**. It never started. There is no measured kappa or second-judge sensitivity
for these scores. The people who checked spelling pairs did not grade answers.

### Planned analysis and stopping rules

The [held-out plan](2026-11-23-weekly-outcome-line-preregistration.md#estimand-and-verdict-rules) averaged the
two readers' scores per question, then compared systems within each world, separately for current and past facts.
It specified paired intervals over worlds, a wild cluster bootstrap, Holm correction within the grep and server
comparison families (Holm, 1979), and O'Brien-Fleming boundaries at 16 and 32 worlds (O'Brien and Fleming,
1979). No counted block started, so none of those tests produced a verdict.

At or above 0.95 accuracy for Opus grep on named subjects, the plan moved to longer histories. After both lengths
reached that ceiling, Amendment 1 moved to described subjects. At or above 0.95 the alias pilot would stop;
below it, the other systems would remain on hold unless each judge had enough errors to check. The planned
construction-label score was unusable. The judge score was below 0.95, but the pools were short.

Garry Tan authorized a separate stage: continue only if gbrain recovered misspellings that grep missed **and**
people judged those spellings fair. Two independent labellers saw the name pairs and evidence session without
system identities or answers. Before opening their responses, the rule required at least 15/20 real pairs to
settle as the same entity. The system comparison paired answers by question ID and used the exact two-sided
McNemar test on disagreements (McNemar, 1947). This was not a test across held-out worlds.

### Where stage 2 departed from its plan

The [dated stage 2 text](2026-11-23-weekly-outcome-line-preregistration.md#amendment-1-2026-11-25-questions-that-describe-their-subject-at-200000-tokens-before-week-1)
specified the question filter, build, and judge that ran. The following differences and additions matter:

1. **Judge pool.** The plan added stage 2 misses to `gpt-6-astra`'s pool. `poolAnswers` accepted only grep
   pilot and judge-check cells and rejected stage 2 cells. Including them would have put that judge above 40,
   but the Opus judge would still have had only 20 errors because stage 2 had no `particle-1` answers.
2. **Readers.** Stage 2 followed its own Opus-only instruction, omitting `particle-1` for cost and doing no
   re-reads. Amendment 1's older closing sentence still specified both readers on every row.
3. **Interruptions.** Instead of pausing between cells for an extension, gbrain and the memory-bank server
   stopped mid-cell. Each resumed on a fresh campaign from its own snapshot.
4. **Intervals.** The plan specified exact McNemar tests. We added the rough paired 95% Wald intervals after
   the fact to show the size of the gaps.
5. **Disagreement lists.** The plan called for listing all discordant IDs. Section 4 gives counts and the IDs
   only a memory system got right. The recount's `--json` output lists both directions.
6. **Decision and fairness.** Neither the continue-or-stop decision nor the human fairness rule was in the
   amendment. The fairness threshold preceded inspection of the labels.
7. **Excluded stop score.** The model-free construction scorer treated answers that stated the current value
   and then narrated earlier values as unsettled. We excluded that reading rather than publish it as accuracy.

## 4. Results

**Observations only.** These are public pilot scores from unchecked judges. The planned held-out comparison
has no estimate. `$/right` means cost per correct answer; agent-only and whole-cell costs cover different work.

### 4.1 Named subjects at 200k and 1M tokens

The grep agent's scores pool the three worlds at each length. Splits follow world order `01`, `02`, `03`.
Agent costs include the reader's search and answer calls, not judging.

| Target | Reader | Right (accuracy) | Right by world | Agent $/right | Judged wrong / judged |
|---|---|---|---|---:|---|
| 200k | `claude-opus-5-5` | 190/192 (0.9896) | 63/64, 63/64, 64/64 | $0.0241 | 2/192 |
| 200k | `particle-1` | 180/192 (0.9375) | 60/64, 60/64, 60/64 | $0.0041 | 12/192 |
| 1M | `claude-opus-5-5` | 192/192 (1.000) | 64/64, 64/64, 64/64 | $0.0344 | 0/192 |
| 1M | `particle-1` | 180/192 (0.9375) | 58/64, 61/64, 61/64 | $0.0060 | 12/192 |

Opus exceeded the 0.95 ceiling at both lengths. `particle-1` fell below it at both lengths. Neither length
supplied the 40 errors required for either judge.

### 4.2 Four systems on one named world per length

Opus read all four rows. For the memory systems, whole-cell costs include ingest, reader, and judge.
The grep costs in Section 4.1 are pooled over three worlds, not whole-cell costs for the two worlds below.

| System | `bg1-dev-01` (200k) | Whole-cell $/right | `bg1-dev-long-01` (1M) | Whole-cell $/right |
|---|---|---:|---|---:|
| Grep agent | 63/64 (0.9844) | Not reported | 64/64 (1.000) | Not reported |
| gbrain | 63/64 (0.9844), `v0.60.768.0` (`528595df`) | $0.056 | 63/64 (0.9844), `v0.60.769.0` (`38831bb6`) | $0.073 |
| Extract-first server | 63/64 (0.9844) | $0.106 | 63/64 (0.9844) | $0.345 |
| Memory-bank server | 59/64 (0.9219) | $0.055 | 62/64 (0.9688) | $0.074 |

On “Which customer is Project Ostrava piloting with?” the memory-bank server said the pilot had been called
off. The judge marked it wrong. Inspection flagged a potentially correct answer; no adjudication changed the score.

### 4.3 Described subjects: stage 1

| Grep reader | All (accuracy) | Right by world | Plain aliases | One-letter misspellings | Agent $/right | Judged wrong / judged |
|---|---|---|---|---|---:|---|
| `claude-opus-5-5` | 173/192 (0.9010) | 57/64, 61/64, 55/64 | 151/158 (0.956) | 22/34 (0.647) | $0.0762 | 19/192 |
| `particle-1` | 171/192 (0.8906) | 59/64, 57/64, 55/64 | 145/158 (0.918) | 26/34 (0.765) | $0.0189 | 20/191 |

Opus exceeded 0.95 on plain aliases only. One `particle-1` answer ran out of turns. It counted as wrong in
the 192 questions but had no judgment among the 191 completed answers. Neither pool reached 40 errors.

### 4.4 Human fairness check on one-letter misspellings

Of 20 real pairs drawn from the 34 questions, both labellers said “same entity” on **1/20**. Labeller 1 said
yes on 1/20 and Labeller 2 on 9/20. A third vote siding with every yes could bring the count to at most 9/20,
below the 15/20 threshold. Both labellers passed 5/5 controls and 2/2 attention pairs. Labeller 2's page logged
much less active time than reported. Labeller 1 alone marked only 1/20 yes. Both asked, unprompted,
“Should an obvious typo count as the same entity?”

### 4.5 Stage 2: the 34 misspelling questions

**Descriptive only, not decision-grade: the items failed the fairness check and `gpt-6-astra` was unchecked.**
Each memory system ingested all three worlds but answered only the 34 selected questions, with Opus reading.
We reused the same 34 Opus grep answers from stage 1. Differences are in percentage points (pp) relative to grep.
The two disagreement columns count questions correct on one side only.

| System | Right | By world (14, 6, 14) | Difference, rough 95% Wald interval (pp) | System only | Grep only | Exact two-sided McNemar p | Whole-cell $/right |
|---|---|---|---|---:|---:|---:|---:|
| Grep agent | 22/34 (64.7%) | 9, 5, 8 | Reference | - | - | - | Not reported |
| Extract-first server | 11/34 (32.4%) | 4, 2, 5 | -32.4 (-50.1 to -14.6) | 1 | 12 | 0.00342 | $1.157 |
| Memory-bank server | 8/34 (23.5%) | 5, 0, 3 | -41.2 (-59.6 to -22.7) | 1 | 15 | 0.000519 | $0.334 |
| gbrain `v0.60.774.0` (`e8791f54`) | 2/34 (5.9%) | 1, 0, 1 | -58.8 (-75.4 to -42.3) | 0 | 20 | 0.00000191 | $1.324 |

Of the 12 grep misses, only the extract-first server recovered `bg1-dev-alias-03:s1_updated:4`, and only the
memory-bank server recovered `bg1-dev-alias-01:s4_conflicting:5`. gbrain recovered none.

The first gbrain run answered **33/34** and the memory-bank run **31/34** before interruption.
Both resumed once using `shootout-cell.ts resume --from-campaign` in snapshot mode at `910f39156`.
Both recorded `resumed_from_its_snapshot: true`. The final files each contain one answer per question.
Commit `f9b0ead10` added checks against repeated questions, repeated ingest, and mixing rehearsal and live records.

## 5. Analysis and Interpretation

**Explanations (Exploratory / Unconfirmed).** These hypotheses explain patterns worth testing. The pilot did
not manipulate the proposed causes independently.

**A searchable name may reduce the task to sorting dates.** A distinctive name occurs in nearly every relevant
session in the named worlds. One search can narrow a long history to the few sessions that mention it. A
reader may then have to distinguish old from current values rather than search a million tokens at once.
For plain aliases, a property can lead to a nickname or role, which can become the next search term. Removing
direct overlap between question and answer passage need not remove that route. We did not disable follow-up
searches to measure how much they contributed.

**A spelling change may change what counts as a correct inference.** In inspected misses, Opus sometimes
noticed the spelling difference and treated the names as distinct. The labellers' question suggests a similar
ambiguity: the generator's identity rule may be stronger than the evidence available to a reader. Separately,
the [gbrain answer](2026-11-23-weekly-outcome-line/pilot/alias-stage2/gbrain/answers.ndjson) for
`bg1-dev-alias-01:s2_corrected:0` quoted “Our newest customer launches weather satellites” but lacked the
line connecting that description to a name. A single retrieved context may have dropped a link that an
interactive search could follow. This is a clue, not a causal diagnosis. No test supplied the missing link
while holding the rest of the context fixed.

**Which comparisons might transfer?** The following are separate studies, not additional observations from
this pilot. Their differences suggest when the file-search recommendation might change:

- **Room to search.** On BEAM-10M, [single-shot gbrain (#567)](2026-11-19-beam10m-newest/results/README.md)
  trailed the file agent by 12.2 pp (95% CI -18.4 to -6.4). With [40 turns on both sides (#735)](2026-12-01-beam10m-agent.md),
  gbrain met the non-inferiority margin on Opus at 2.81x lower query cost per correct answer, with 0 vs 6
  context overflows. Those runs do not isolate the effect of tool access. They do suggest testing query cost
  and overflow separately from accuracy when many matches compete for context.
- **How the question identifies a subject.** [Live Recall (#750)](2026-12-05-readme-refresh-v060806-live-recall.md)
  favored interactive gbrain over grep on paraphrased personal notes for both primary readers, not measurably
  for Neon or Sol. In [Bitter Lesson (#737)](2026-12-02-bitter-lesson-memory.md), a compact entity-and-claim
  index helped on renamed entities, but shipped `gbrain-f6` trailed plain hybrid search overall. The usefulness
  of linking aliases need not imply that a particular implementation finds those links.
- **What the comparison asks.** [BG1-C2 (#781)](2026-12-06-bg1-c2-v060809-results.md) compared memory
  systems on sealed histories, not against this grep agent. Its aggregate results coexist with a 7.4 pp
  gbrain deficit against the memory-bank server on `s8_history`. Recovering every change may require different
  evidence from finding the latest one.
- **Who can see or trust the answer.** [Role permissions (#745)](2026-12-05-readme-refresh-v060806-permissions.md)
  measured exposure of restricted text. [Memory trust (#743)](2026-12-05-readme-refresh-v060806-memory-trust.md)
  measured adoption of planted claims. A name might be easy to find even when a reader should not see or believe
  the match. A high lookup score cannot answer either question.

## 6. Threats to Validity and Limitations

**Internal validity.** The judges never passed through the planned calibration procedure. The Project Ostrava
answer illustrates how a single unadjudicated judgment could matter: one question is 1.6 points out of 64.
With one shared named world at each length there is no between-world interval. The worlds and gbrain releases
changed together. The excluded construction scorer cannot independently confirm the stopping decision.
Two stage 2 cells resumed mid-run; checkpoint records establish continuity of answers, not that an uninterrupted
run would have produced identical text. Stage 2's exact tests and approximate intervals compare questions
within three worlds, not independent replications across worlds. They cannot repair the failed fairness check.

**Construct validity.** The latent plan defines two spellings as one identity. The text need not make that
identity clear to a careful reader. The task may reward guessing a typo rather than remembering a fact.
The speed caveat further limits the human check. Agreement on “same entity” is not overall inter-rater
agreement and is not a validation of the model judges.

**External validity.** Public synthetic conversations do not represent every private notebook or multi-million-token
log. The memory systems saw one packed context; the grep agent could ask follow-up questions. These are system
comparisons, not an isolated test of indexing. A low cost for agent calls alone is not an all-in cost comparison.

### What remains untested

- [ ] gbrain and both memory servers on the 158 plain aliases.
- [ ] `particle-1` with those systems at 1M and in stage 2. The 200k re-reads ran but are not committed,
  so this report gives no score for them.
- [ ] More than one named world per length for the memory systems, or any sealed weekly world.
- [ ] Interactive gbrain on these questions, or matched changing-fact pilots on histories of at least 10M tokens.
- [ ] Paraphrased personal notes across channels, access boundaries, or false claims under this protocol.
- [ ] Answer judgments checked against human labels or a blind multi-family model panel on these outputs.

## 7. Open Questions and Falsification Criteria

Does file search still work when the name appears in many unrelated sessions? Can people reliably resolve the
same subject across paraphrases that share no distinctive terms? If a reader sees both the description and its
link to a name, does it recover the corrected value? How often must an index be reused to offset ingest?

### What evidence would reverse this recommendation

This is a **proposed follow-up**, not a criterion applied retrospectively to #652.

1. Preregister at least 32 sealed changing-fact worlds. Use either histories of at least 10M tokens that stress
   the file agent's turn or context limits, or paraphrased descriptions that require linking entities without
   a shared search term. Before comparing systems, require blind agreement by both human raters on “same entity”
   for `>=15/20` sampled pairs and cross-family judge calibration on `n >= 100` items with `>=40%` judged wrong
   and Cohen's `kappa >= 0.6`.
2. Pair the same questions across gbrain with a single 8k context, gbrain with 40 turns of interactive tools,
   and `grep`+`read` with 40 turns. Use `claude-opus-5-5` and `particle-1` on every arm. Compare paired
   differences by world, specify the Holm family in advance, and include amortized ingest in cost per right answer.
3. Reverse “start with file search” only if Opus grep falls **strictly below 90%** on the fair, calibrated
   questions **and** a gbrain arm meets one of these criteria on both primary readers:
   - **Accuracy:** `>=+5.0` pp over grep, positive on both readers, with Holm-adjusted two-sided `p < 0.05`.
   - **Efficiency:** establish non-inferiority at a `-3.0` pp margin, with `>=2.0x` lower all-in cost per
     correct answer and zero context overflows.

## 8. Reproduction Guide and Artifacts

### Tier 1: Offline verification ($0 API)

Use the repository root at `1a741608c5d0f96c134eceb15cb7751152f9cfbe` with Bun and dependencies installed.
No model keys are needed. The first command prints a summary. The second adds every discordant ID. The test
asserts expected values against the records and checks that the excluded stop scores stay off this page.

```sh
bun eval/runner/weekly-line/results-recount.ts
bun eval/runner/weekly-line/results-recount.ts --json
bun test test/eval/weekly-line-results.test.ts
```

Expected: named grep 190/192 and 192/192 on Opus, 180/192 at both lengths on `particle-1`; alias grep
173/192 and 171/192; stage 2 grep 22/34, extract-first 11/34, memory-bank 8/34, gbrain 2/34.
The JSON includes `stage2_resumes` with 33 and 31 first-run answers and both snapshot flags true.
The recorded test result was `3 pass, 0 fail` in about 0.4 s. A recount verifies arithmetic on stored
judgments, not the judgments themselves.

Optional: verify the alias worlds against the generator. Run in a disposable copy of the checkout because the
validator writes `<id>.validation.json` under the set's `render/` directory.

```sh
for id in bg1-dev-alias-01 bg1-dev-alias-02 bg1-dev-alias-03; do
  bun eval/custody/bg1/validate.ts --dev "$id" --set eval/data/changing-facts-v1/dev
done
```

Expect `status=pass gates=none` for all three, with sessions/tokens `146 / 184402`, `154 / 183173`, and
`153 / 185314`. To verify file identities and rendered lengths for all cohorts without writing files, run in Bash:

```sh
sha256sum eval/data/changing-facts-v1/dev/worlds/bg1-dev-{,long-,alias-}0[123]/world.json
bun -e 'import {worldTokens} from "./eval/generators/changing-facts-gen.ts";
for (const file of process.argv.slice(1)) {
  const w = await Bun.file(file).json();
  console.log(w.id, w.sessions.length, worldTokens(w));
}' eval/data/changing-facts-v1/dev/worlds/bg1-dev-{,long-,alias-}0[123]/world.json
```

### Public artifact map

| Evidence | Committed location and contents |
|---|---|
| Task construction | [Development set](../../eval/data/changing-facts-v1/dev), `worlds/<id>/plan.json`, `world.json`, `questions.json` |
| Per-cell records | [Pilot root](2026-11-23-weekly-outcome-line/pilot): `run-config.json`, `receipt.json`, `rows.ndjson`, `answers.ndjson`, `judgments.ndjson`, and `leases/` summaries |
| Named pilots | [200k](2026-11-23-weekly-outcome-line/pilot/named-200k) and [1M](2026-11-23-weekly-outcome-line/pilot/named-1m): `grep-agent-pilot/`, `gbrain/`, `extract-first/`, `memory-bank/` |
| Alias stage 1 | [Grep pilot](2026-11-23-weekly-outcome-line/pilot/alias-stage1/grep-agent-pilot) and [question split](../../eval/runner/memory-qa/bg1-names.ts) |
| Extra answers for judge checks, not calibration labels | [200k](2026-11-23-weekly-outcome-line/pilot/named-200k/grep-agent-judge-check), [1M](2026-11-23-weekly-outcome-line/pilot/named-1m/grep-agent-judge-check), [alias](2026-11-23-weekly-outcome-line/pilot/alias-stage1/grep-agent-judge-check) |
| Alias stage 2 | [All three systems](2026-11-23-weekly-outcome-line/pilot/alias-stage2), including [gbrain resumes](2026-11-23-weekly-outcome-line/pilot/alias-stage2/gbrain/leases) and [memory-bank resumes](2026-11-23-weekly-outcome-line/pilot/alias-stage2/memory-bank/leases) |
| Recount and assertions | [results-recount.ts](../../eval/runner/weekly-line/results-recount.ts), [weekly-line-results.test.ts](../../test/eval/weekly-line-results.test.ts) |

In the six external-server receipts, the version and capability blocks are represented by pointers to each
kind's `capability.json` and hashes of the original blocks. Counts, answers, judgments, and costs are unchanged.

### Tier 2: Live rerun (paid API)

Live inference requires `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `PARTICLE_API_KEY`, `VOYAGE_API_KEY`,
`ripgrep 14.1.0`, and Docker for the [BG1-C server bundles](../comparison-systems.md). Use the published
worlds, not fresh synthetic replacements. The [pilot runner](../../eval/runner/weekly-line/pilot.ts) defaults
to the newest release if unspecified. These commands show the plans for the historical builds. They do not
launch paid calls:

```sh
bun eval/runner/weekly-line/pilot.ts plan --length standard --world-end 2026-11-22 --gbrain v0.60.768.0@528595df98b0277640673455d8640e8887a6d1e9
bun eval/runner/weekly-line/pilot.ts plan --length long --world-end 2026-11-22 --gbrain v0.60.769.0@38831bb696139024923e9bc43e3da0d7993951e9
bun eval/runner/weekly-line/pilot.ts plan --length alias --world-end 2026-11-22 --gbrain v0.60.774.0@e8791f54e6b12cfa307363c3414b5bfe43db0b8a
```

For a live replication, use the runner's `campaigns` mode with fresh output directories and compare each
configuration with the published `run-config.json` before executing it. Match the actual subset in Section 4,
not all planned cells. For stage 2 use `--length alias --misspelling-stage` and reuse the corresponding stage 1
grep answers. Live outputs and prices may change. Historical agent-only costs were $0.024-$0.076/right
for Opus and $0.004-$0.019/right for `particle-1`. Whole-cell costs ranged from $0.055-$0.345/right in the
named pilots and $0.334-$1.324/right in stage 2.

### Tier 3: Private evidence

Raw human labels remain private. Section 4.4 gives the aggregate results for 20 real pairs, 5 controls, and
2 attention checks per labeller. The public recount cannot reconstruct those votes. No sealed Set W world
was minted. The uncommitted 200k re-reads are not part of the public results.

### Independent non-author verification

Independently verified (read-only, `$0` API) on 2026-12-14 against `garrytan/gbrain-evals` base commit `1a741608c5d0f96c134eceb15cb7751152f9cfbe` by a non-author verifier (`google/gemini-4-neon`): `results-recount.ts`, `results-recount.ts --json`, `weekly-line-results.test.ts` (3/3 pass), all 9 `world.json` SHA-256 digests and `cl100k_base` `worldTokens`, and `pilot.ts plan` dry runs all exited 0 and matched every table and prose figure to the exact digit. All 14 external citations, 7 Stage-2 plan departures, exact `## Disclosures`, and untouched immutable preregistration and raw pilot receipts were confirmed directly against committed repository records.

## References

### Memory, retrieval, and benchmarks

- Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, and Dong Yu. [*LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory*](https://arxiv.org/abs/2410.10813). arXiv:2410.10813 (v1 2024-10-14; v2 2025-03-04).
- Adyasha Maharana, Dong-Ho Lee, Sergey Tulyakov, Mohit Bansal, Francesco Barbieri, and Yuwei Fang. [*Evaluating Very Long-Term Conversational Memory of LLM Agents*](https://arxiv.org/abs/2402.17753). arXiv:2402.17753 (submitted 2024-02-27).
- Mohammad Tavakoli, Alireza Salemi, Carrie Ye, Mohamed Abdalla, Hamed Zamani, and J Ross Mitchell. [*Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in LLMs*](https://arxiv.org/abs/2510.27246). arXiv:2510.27246 (v1 2025-10-31; v2 2026-02-21).
- Charles Packer, Sarah Wooders, Kevin Lin, Vivian Fang, Shishir G. Patil, Ion Stoica, and Joseph E. Gonzalez. [*MemGPT: Towards LLMs as Operating Systems*](https://arxiv.org/abs/2310.08560). arXiv:2310.08560 (v1 2023-10-12; v2 2024-02-12).
- Preston Rasmussen, Pavlo Paliychuk, Travis Beauvais, Jack Ryan, and Daniel Chalef. [*Zep: A Temporal Knowledge Graph Architecture for Agent Memory*](https://arxiv.org/abs/2501.13956). arXiv:2501.13956 (submitted 2025-01-20).
- Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, and Deshraj Yadav. [*Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory*](https://arxiv.org/abs/2504.19413). arXiv:2504.19413 (v1 2025-04-28).
- Nelson F. Liu, Kevin Lin, John Hewitt, Ashwin Paranjape, Michele Bevilacqua, Fabio Petroni, and Percy Liang. [*Lost in the Middle: How Language Models Use Long Contexts*](https://arxiv.org/abs/2307.03172). arXiv:2307.03172 (v1 2023-07-06; v3 2023-11-20).
- Rich Sutton. [*The Bitter Lesson*](http://www.incompleteideas.net/IncIdeas/BitterLesson.html) (March 13, 2019).
- Arjun Kumar. [*The bitter lesson for agent memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory). Hatchery blog (2026-12-02).
- Stephen Robertson and Hugo Zaragoza. [*The Probabilistic Relevance Framework: BM25 and Beyond*](https://doi.org/10.1561/1500000019). Foundations and Trends in Information Retrieval (2009). DOI: `10.1561/1500000019`.

### Statistical methods

- Quinn McNemar. [*Note on the sampling error of the difference between correlated proportions or percentages*](https://link.springer.com/article/10.1007/BF02295996). Psychometrika, 12(2):153-157 (June 1947). DOI: `10.1007/BF02295996`.
- Sture Holm. [*A Simple Sequentially Rejective Multiple Test Procedure*](https://www.jstor.org/stable/4615733). Scandinavian Journal of Statistics, 6:65-70 (1979). DOI: `10.2307/4615733`.
- Peter C. O'Brien and Thomas R. Fleming. [*A Multiple Testing Procedure for Clinical Trials*](https://pubmed.ncbi.nlm.nih.gov/497341/). Biometrics (September 1979). [JSTOR](https://www.jstor.org/stable/2530245).
- Jacob Cohen. [*A Coefficient of Agreement for Nominal Scales*](https://journals.sagepub.com/doi/10.1177/001316446002000104). Educational and Psychological Measurement, 20(1):37-46 (April 1960). DOI: `10.1177/001316446002000104`.

### Related studies in garrytan/gbrain-evals

- [BG1 changing-facts battleground](2026-11-15-changing-facts-battleground-results.md) (2026-11-15) and
  [BG1-C confirmation](2026-11-19-changing-facts-confirmation-results.md) (2026-11-19).
- [BEAM-10M, single shot](2026-11-19-beam10m-newest/results/README.md) (#567, `102e59a31`) and
  [interactive agent](2026-12-01-beam10m-agent.md) (#735, `df1097903`).
- [Bitter Lesson memory evaluation](2026-12-02-bitter-lesson-memory.md) (#737, `e76d6801d`).
- [Live Recall, phase 2](2026-12-05-readme-refresh-v060806-live-recall.md) (#750, `d0f77efb9`).
- [BG1-C2 changing-facts confirmation](2026-12-06-bg1-c2-v060809-results.md) (#781, `8ef1d8ef1`).
- [Role-scoped permissions](2026-12-05-readme-refresh-v060806-permissions.md) (#745) and
  [planted false claims](2026-12-05-readme-refresh-v060806-memory-trust.md) (#743), both on `754180980e9f`.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

See [the disclosure policy](../disclosures.md) for the full list of relationships.

## Changelog

### 2026-12-14: Convert report to the 8-section research-first standard

Separated the pilot observations from exploratory explanations. Added checked references, a proposed reversal
test, and an artifact map distinguishing offline, live, and private evidence. No benchmark numbers changed.
The revision used model-assisted drafting from frozen public evidence (`openai/gpt-6.3-astra`), followed by
independent read-only non-author verification (`google/gemini-4-neon`, 2026-12-14) of all numbers, citations,
Tier-1 offline reproduction commands, and immutable artifact integrity.

### 2026-11-26: Stage 2 described as it ran

A new part, "Where stage 2 departed from its plan", names each place stage 2 differs from its dated plan in Amendment
1: the judge pool (the plan added stage 2's wrong answers to it; the pool code never took them, and labelling could not
have run either way), the readers (claude-opus-5-5 only, against Amendment 1's closing line), the two resumed cells,
the unplanned Wald interval, where the discordant ids are, and the continue-or-stop rule and fairness check, which the
plan doesn't hold. The judge-check wording no longer says the check was against people: it uses gold and model labels,
and the people's fairness check is a separate check. "What we didn't measure" now says the 200,000-token particle-1
re-reads ran but are not committed. No number changed. Why: the results audit of #652 found the page and the plan
disagreeing on the judge pool and the readers.

### 2026-11-26: Results published

First version (#652).

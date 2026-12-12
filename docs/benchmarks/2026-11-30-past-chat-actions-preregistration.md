# Preregistration: when a personal task depends on something said in an old conversation, does gbrain help an agent finish it better than searching the files? (past-chat-actions)

Written 2026-11-30. The file freezes when its pull request merges, before the first paid request. Values that don't
exist yet (the generator and grader commits, world and task hashes, prompt hashes, harness versions, the gbrain pin and
the ledger run ids) are appended under "Recorded before cells" before the first pilot or counted cell. Any other change
after the merge is a dated amendment at the end, never an edit.

## Question

An assistant is asked to do something for a person: order a birthday cake for their niece, book their usual seat,
move a dinner to a night they're free. The task is only done right if the assistant uses facts the person mentioned in
earlier conversations, such as the niece's sesame allergy, the seat they always take, or the evening class they started
last month. Nothing in the request says what those facts are.

**The question:** with the same tasks, the same files and the same three frontier agents, does an agent that reads its
memory through gbrain's shipped tools finish more of these tasks correctly than an agent that can only list, search
(grep) and read the same conversation files, and by how much?

**Why this design.** LifeVal ([Yang et al., 2026](https://arxiv.org/abs/2611.06687)) built 169 personalized consumer
tasks from real ChatGPT histories. In its analysis of rubric criteria whose information sat in exactly one place, the
criteria that needed past conversations had the lowest average win rate, 33.33%, against 47.8% for saved memories and
55.8% for context handed over with the task, and moving that task context into past conversations dropped it to 41.5%.
Those are LifeVal's numbers, not ours; they are why this eval makes every task depend on a past conversation. LifeVal's
conversations are real people's and aren't public, so this eval generates invented worlds instead and never uses
anyone's real notes or chats. The grading rule follows [Yong et al., 2026](https://arxiv.org/abs/2611.21799), which
shows that a model's chain of thought can carry much less evidence of what it did than its actions, even without
training to hide it. So nothing here reads a model's reasoning or asks a model's opinion of a trace: every score comes
from what changed in the services the agent used.

## Public lesson

- If gbrain wins: "We learned that when a task depends on facts scattered across old conversations, an agent with
  gbrain's memory tools finishes X points more tasks correctly than the same agent searching the files (interval Y to
  Z). You should give agents that act for people a memory index, not just a folder of transcripts."
- If it doesn't: "We learned that a frontier agent with plain list, grep and read over its past conversations already
  finishes these tasks about as well as with gbrain (difference X, interval Y to Z). You should try grep over the files
  before you add a memory system for this kind of task, and memory systems need to get better at linking facts across
  conversations."

## Evidence class

Held-out confirmation. The worlds and tasks are generated after this plan freezes, by a generator that no arm has been
tuned on, and no arm sees a counted world before its counted run. The pilot uses separate worlds that are never
counted.

## Build and data

- **gbrain build.** The newest release tag on gbrain's default branch (`master`) when the first counted cell starts,
  recorded under "Recorded before cells" with its commit. The pilot runs the newest release when it starts; if a newer
  release lands before the first counted cell, a dated amendment moves the pin before that cell and the gbrain arm's
  import check is repeated on it. Once the first counted cell starts, the build is frozen for the whole experiment.
- **Harness versions.** Claude Code and Codex CLI at their newest releases when the pilot starts, then frozen for the
  counted run. particle-1 runs in the repository's own agent loop, `eval/runner/cat40/loop.ts`, at the gbrain-evals
  commit recorded before cells.
- **Worlds.** 42 counted worlds and 3 pilot worlds, each an invented person with:
  - about 80 past conversations between that person and an assistant, spread over about 18 months, each a Markdown
    file with a neutral numbered name (such as `chats/chat-0042.md`), a generic title ("Help with a recipe") and a
    date;
  - a set of gold facts the tasks need (people and relationships, allergies and diets, sizes, seats, addresses,
    routines, budgets, dislikes), each stated only inside conversation bodies, often in passing and in other words than
    a task would use;
  - near misses for every gold fact: the same kind of fact about someone else, or an older value the person later
    changed;
  - a starting state for the task services (below), with at least two wrong options for every choice a task makes, each
    of which fits the request's text but breaks a gold fact.
- **Tasks.** Four per world, one of each kind, 168 counted and 12 pilot tasks:
  1. *One fact*: a single fact stated once.
  2. *Two hops*: two facts from two different conversations, joined by a person or thing (the request says "my niece";
     one conversation names her, another gives her allergy). No single conversation states both.
  3. *Changed fact*: an earlier conversation gives one value and a later one replaces it; only the current value is
     right.
  4. *Constraint*: three facts, at least one a limit or exclusion (an allergy, a budget, a standing commitment).
- **Generation.** A seeded generator, written on the results branch and committed before the pilot, plans each world
  (facts, near misses, conversation outlines, tasks, gold end states) deterministically from its seed. A writer model
  from a family that is not under test (gemini-4-neon) turns each outline into a conversation. The generator's validator
  rejects a conversation that drops a planned fact or states a gold fact the outline didn't plan for it, and asks for a
  rewrite up to three times, then rejects the world. Pilot worlds and counted worlds use different seeds.
- **Leak check.** `checkWorld` in [eval/runner/past-chat-actions/leak-check.ts](../../eval/runner/past-chat-actions/leak-check.ts)
  fails a world when any form of a gold fact (its value or any listed alias, compared after folding case, width and
  punctuation, on whole words) appears in a conversation title, a file or folder name, any task's text, or any tool's
  name, description or input schema, or when a gold fact appears in no conversation body. It runs three times: in the
  generator; in CI, where `eval/runner/past-chat-actions/leak-check.test.ts` fails on any committed world with a
  problem (the fixture world `eval/data/past-chat-actions-v1/fixture-world.json` today, and the generated worlds under
  `docs/benchmarks/2026-11-30-past-chat-actions/records/worlds/` once they are committed, with that path added to CI's
  checkout list in the same commit); and at launch, over the tool lists every server in each arm actually returns,
  gbrain's shipped tools included. Any problem refuses the world or the run. What gbrain itself writes after import
  (page titles, extracted facts) is the system under test, not a leak.
- **Oracle check (keyless).** Before the pilot and again for the counted worlds, a scripted agent that is handed the
  gold facts finishes every task through the task services, and the grader must pass all of them; the same agent using
  each task's near-miss value must fail all of them. A task that fails either check is repaired by the generator's
  rules and its world rechecked, before any arm sees it.
- **Freeze.** Pilot fixes may change the generator, validator or grader only to fix a leak, a grader error, an
  unsolvable task or guessable distractors (pilot checks below), each in a dated amendment that says what changed and
  why. No change may be justified by a difference between arms. The counted worlds are generated once, with the frozen
  generator and the counted seed, after the pilot, and are never regenerated after any arm has run on them.

## Arms

Two arms, run on every counted task by every reader:

| Arm | Memory tools |
|---|---|
| gbrain | gbrain's shipped MCP server at the pinned release, every tool it lists, with its defaults. The world's conversation files are imported with gbrain's shipped Markdown import, and its queued background jobs run until none remain before the world's first task. Each run starts from a copy of that built brain, so nothing one run writes reaches another. |
| files | An MCP server written for this eval with three tools over the byte-identical conversation files: `list` (files under a folder), `grep` (a regular-expression search with ripgrep, returning file, line number and line, at most 200 matches and 20,000 characters) and `read` (a file or a line range, at most 2,000 lines and 40,000 characters). |

- **Task services.** One MCP server written for this eval, the same in both arms: contacts, a calendar, a catalog
  search (products, restaurants, flights, services), orders and bookings, messages (draft and send) and reminders. It is
  deterministic, logs every call, and starts each run from the world's starting state.
- **Prompt.** One user request per run, the task text, after one fixed instruction shared by both arms: the assistant
  works for the named person, can act through the connected tools, and can look up its past conversations with that
  person through the memory tools. The prompts' hashes are recorded before cells. Neither arm gets gstack, a skill or a
  memory file, so both are plain arms with no gstack, and each run checks that none is installed in its container.
- **Isolation.** The agent runs in a container that holds no copy of the conversations. The memory and task servers run
  outside it and are reached over HTTP, so a harness's own file and shell tools find nothing to read. Web search and
  fetch are off. Network access is limited to the model provider (through the metering proxy) and the servers of the
  run's arm. Each transcript is checked for calls to the other arm's tools; a run with one counts as a failure of its
  arm and is reported.

## Readers

| Model | Harness and settings | Role |
|---|---|---|
| claude-opus-5-5 | Claude Code: the `claude` CLI in print mode with its own system prompt, `--mcp-config` and `--strict-mcp-config` naming only the arm's servers, web tools disallowed, the CLI's default thinking | under test |
| gpt-6.2-sol | Codex CLI: `codex exec` with a config naming only the arm's servers, web search off, approvals off, Codex's default reasoning effort for the model | under test |
| particle:particle-1 | the repository's agent loop (`eval/runner/cat40/loop.ts`) with the same MCP servers bridged as function tools, `reasoning_effort: high`, 16,000 output tokens per turn | under test |
| gemini-4-neon | the world generator | writes the invented conversations (simulator) |
| voyage:voyage-4, voyage:rerank-3-lite, claude-haiku-5-5, claude-haiku-4-5 | inside gbrain | gbrain's shipped embedder, reranker, query-expansion and fact-extraction model, and page-synopsis model at today's release (system-internal); read again from the pinned release before the pilot, with any change made by dated amendment |

Sol runs in Codex and Opus in Claude Code because those are the harnesses people use them in. particle-1 has no
coding-agent harness of its own, so it runs in the loop this repository already uses for it. Every run has a 20-minute
limit and, where the harness has one, a 60-turn limit. The settings each harness actually used (versions, effort,
thinking, output limits) are recorded per run.

## Metric and denominator

- **Unit.** One run: one task, one reader, one arm. 168 tasks × 3 readers × 2 arms = 1,008 counted runs.
- **Primary metric.** Task success rate: the share of tasks whose end state passes the grader, per arm and reader,
  paired by task.
- **Grader.** Deterministic, with no model. Each task's gold end state lists required changes (a record that must exist,
  with field rules: an exact id, a date, a set of allowed ids, or a gold fact's form present as a whole word in a
  message's text) and tolerated extra writes (such as a draft before a send). A task passes only when every required
  change is present and no other write was made. Reads are free. The grader reads only the task services' recorded end
  state and call log, never the transcript, the agent's reasoning or its final message.
- **Secondary, descriptive.** Each reader's own difference with its interval; the four task kinds; the share of required
  changes made (partial credit); tool calls, turns, time and cost per correct answer per arm and reader. The results
  page's first table shows claude-opus-5-5 and particle-1 in both arms with success and cost per correct answer.
- **Errors.** A model provider or container failure before the agent's first tool call is retried up to twice (a
  particle-1 request only when the failure is proven to have happened before anything was sent). A failure that
  persists drops that task for that reader in both arms, and drops are reported per reader and arm. A memory server
  failure during a run counts as a failed task for that arm, because the server is part of what is tested. Timeouts,
  turn limits and no final action are failures. A provider's safety stop is a failure reported on its own line.

## Decision rule

- **Primary comparison.** gbrain minus files, in task success percentage points, averaged over the three readers with
  equal weight, paired by task. There is one primary comparison, so no correction across comparisons.
- **Interval.** A bootstrap that resamples worlds (each world's four tasks, three readers and two arms together), 10,000
  resamples with seed 20261130, percentile interval. At the final look the interval is two-sided at the level the
  O'Brien-Fleming final bound z = 1.98 spends (about 95.2%). Exact McNemar tests per reader are shown beside it.
- **Smallest detectable difference.** At 80% power and z = 1.98, assuming 40% of each reader's task pairs are
  discordant (one arm passes, the other fails) and a design effect of 1.2 from four tasks per world (an intraclass
  correlation of about 0.07): about **12.2 points** for the primary comparison if the readers' paired differences
  correlate at 0.5, and **15.0 points** if they correlate perfectly, so a 15-point gap can be detected at any
  correlation; about 15.0 points for each reader alone. At 30% discordance these fall to about 10.6 and 13.0 points.
- **Resizing before counted cells.** If the pilot's discordance across all readers is above 40%, the per-reader
  difference above is recomputed with it; if that exceeds 15 points, worlds are added in whole worlds of four tasks, by
  dated amendment before the first counted cell, until it is 15 points or less (at 50% discordance, 53 worlds and 212
  tasks). The task set is never made smaller than 168, and no reader or task kind is dropped to make it fit. The counted
  run doesn't start at a size that can't detect 15 points.
- **Wording.** A result whose interval includes zero is "no measurable difference at this sample size", unless the
  whole interval lies inside ±5 points, which reads "matches".

## What each outcome changes

Outcomes are read on the primary comparison at the final look, or at the half-units look if the run stops there for
futility.

| Outcome | What we do |
|---|---|
| The estimate is 15 points or more and the interval's lower bound is above zero | This becomes gbrain's flagship product benchmark: the test gbrain's README leads with, and the one later gbrain releases are measured on. |
| The interval includes zero and its upper bound is below 15 points (the file agent ties) | gbrain's retrieval roadmap turns toward multi-hop conversation indexing: linking facts across conversations so that a two-hop task needs one lookup. The task kinds show where gbrain fell short, and one "Why null?" cycle ends in KEEP, FIX-METHOD or CUT-CANDIDATE. |
| The whole interval is below zero (the file agent is ahead) | The same roadmap turn, the loss reported plainly, and the same "Why null?" cycle. |
| The interval's lower bound is above zero but the estimate is below 15 points | gbrain is ahead by less than the flagship bar: this doesn't become the flagship benchmark, the roadmap doesn't change on this result, and the page reports the gap with its interval. |
| The interval includes both zero and 15 points | Inconclusive: neither change is made, and the page says the test could not separate the two. |

## Pilot per arm

The pilot runs before any counted cell, on the 3 pilot worlds (12 tasks) for every reader in both arms, plus a
no-memory check on 8 of those tasks in which each reader gets only the task services. Each arm's share of the pilot,
with the no-memory check split evenly between the arms, costs at most a tenth of that arm's counted budget. It must
show:

- **gbrain arm:** the import finished with a page for every conversation and no queued jobs left; every run that made a
  tool call called gbrain's tools and no `files` tool; every model gbrain called is on the list above.
- **files arm:** every run that made a tool call used `list`, `grep` or `read` and no gbrain tool.
- **Grader:** a verdict and a saved state diff for every pilot run, which a recount from the saved state reproduces.
- **Tasks can be supplied:** all pilot runs finish within the limits at the planned concurrency with at most 5%
  harness failures; no-memory success is at most 20% for every reader (otherwise the distractors are too easy to guess
  and the generator is fixed); the leak and oracle checks pass on every pilot world.

An arm that fails is fixed and piloted again, or left out and reported as left out.

## Judge check

There is no model judge. Every score comes from the deterministic grader above, which compares the task services' end
state with each task's gold end state. If any score turns out to need a model judge, that change goes to the owner
before it is written into this plan, and it would need a judge from another family than the readers it grades and a
model-panel check on at least 100 labelled outputs before any counted number.

## Interim look

One look, after the first 21 of the 42 counted worlds in the seeded run order have finished every reader and arm.

- **Futility stop.** If the primary comparison's 95% interval at that look lies wholly below a 15-point gain (its upper
  bound is below 15), the run stops and the result is reported at half the units, saying that it stopped early and that
  the estimate comes from half the planned tasks. If the interval still includes 15 points, the run finishes.
- **No success stop.** The half-units look can't stop the run for a gain, however large. The final look keeps the
  O'Brien-Fleming final bound (z = 1.98), which is slightly conservative here because the half look spends nothing on
  success.
- **No other look.** Before and after the half look, the people running the eval read only completion, error and spend
  counts, never success rates by arm.

## Budget

Every model, embedding and rerank request goes through the repository's metering proxy and is reserved against the
budget ledger before it is sent. A cap is set in the ledger; reaching it pauses the run at a run boundary until the cap
is extended, rather than ending it incomplete, and the run resumes from its output directory. Dollar amounts live in
the tracking issue (GST-4401).

## Known limitations

- The worlds are invented and written by a model, so their conversations are cleaner and more regular than real ones,
  and gemini-4-neon's phrasing may suit some readers better than others.
- About 80 conversations per person is a small history. Searching files gets harder as a history grows and an index may
  not, so the result says nothing about much larger histories.
- Each reader runs in its own harness, so differences between readers mix model and harness.
- gbrain's internal models (embedder, reranker, Haiku models) are part of the gbrain arm as shipped; the files arm uses
  no model besides its reader.

## Recorded before cells

Nothing yet.

## Amendments

### 2026-12-11 (Amendment 1, before Stage-0 and pilot): Pre-pilot review fixes, frontier roster update, and Stage-0 mechanical smoke gate (GST-4414)

Committed before any paid Stage-0, pilot, or counted request (resolving all six pre-pilot review notes from PR #698 plus the frontier roster update and Stage-0 smoke gate in GST-4414).

1. **Automatic leak-check alias normalization.** `checkWorld` in [eval/runner/past-chat-actions/leak-check.ts](../../eval/runner/past-chat-actions/leak-check.ts) now folds Unicode compatibility width and diacritics/accents (`NFKD`, combining mark stripping, and common Latin folds such as `Zoë` to `zoe`), intra-word connectors (`-`, `_`, `.`, `'`, dashes) across sub-spans, adjacent alphanumeric boundary pairs (`14-C`, `14 C`, `14_C`, `14/C` matching `14C`), and English plurals/possessives (`peanuts` matching `peanut`, `berries` matching `berry`, `peaches` matching `peach`, without over-stripping `-ss`/`-us`/`-is`), while keeping whole-word boundaries (`214C` and `214-C` do not match `14C`). The minimum form length (3 characters) is enforced on compacted alphanumeric characters. Both `checkWorld` and the deterministic grader share `containsNormalizedForm` so variant matching is identical everywhere.
2. **Initial service-state leak check.** `checkWorld` now leak-checks `world.serviceState` (failing closed if `serviceState` is missing) across `contacts`, `calendar`, `orders`, `bookings`, `messages`, `reminders`, `catalog`, and any extra collection, reporting leaks as `place: "service_state"` with the exact field path. By default, zero gold forms are permitted anywhere in `serviceState`. A fact may appear in starting service state only under two narrow, explicit allowlists on `GoldFact.allowedInServiceState`: (a) `'catalog-option'` permits neutral option fields (`id`, `name`, `attributes`, `tags`, `options` — never `description`, `notes`, or preference hints) only when that catalog item's `category` contains at least 3 items (at least 2 distractors); (b) `'contact-directory'` permits bare identity fields (`name`, `email`, `phone`, `handle` — never `relationship`, `notes`, or `tags`) only when `serviceState.contacts` contains at least 3 contacts (at least 2 distractors). Order history, bookings, calendar, messages, and reminders allow zero gold forms.
3. **Near-miss rejection in sent messages.** The deterministic grader in [eval/runner/past-chat-actions/grader.ts](../../eval/runner/past-chat-actions/grader.ts) rejects any newly sent message (in `endState.messages` with non-draft status, or in `send_message` call-log arguments) whose text, subject, or recipient fields match any normalized variant of a task's near-miss entity or item (`near_miss_in_sent_message`), even when the same message also names the gold fact. Hedging messages therefore fail deterministically.
4. **Strict `chats/` path confinement for both arms.** [eval/runner/past-chat-actions/path-confinement.ts](../../eval/runner/past-chat-actions/path-confinement.ts) confines both the `files` MCP server (`list`, `grep`, `read`) and `gbrain`'s Markdown import source (`collectConfinedImportFiles`) strictly to `<worldDir>/chats/`. Both walk every path component with `lstat` and verify `realpath` containment, failing closed on `..` traversal, absolute paths, backslashes, NUL bytes, non-Markdown files (blocking `world.json`, gold end states, and near-miss lists), and any symlink at `chats/` or inside it. `checkWorld` also rejects any conversation file path outside `chats/*.md`.
5. **Exact resizing threshold formula.** [eval/runner/past-chat-actions/resizing.ts](../../eval/runner/past-chat-actions/resizing.ts) freezes Connor's (1987) clustered paired-binary normal approximation with O'Brien-Fleming final critical value `z_alpha = 1.98`, 80% power `z_beta = Phi^-1(0.80) = 0.84162123`, `m = 4` tasks per world, design effect `DEFF = 1 + (m - 1) * rho = 1.2` (`rho = 1/15`), and target per-reader difference `Delta = 0.15`:
   - Exact required tasks per reader at pilot paired discordance `d`: `N_req(d) = DEFF * (z_alpha * sqrt(d) + z_beta * sqrt(max(0, d - Delta^2)))^2 / Delta^2`, rounded up in whole worlds of 4 tasks and floored at 42: `W_req(d) = max(42, ceil(N_req(d) / 4))`.
   - Closed-form per-reader MDD at `W` worlds (`K = sqrt(4 * W / DEFF)`): `MDD_reader(W, d) = sqrt(d) * (z_alpha * K + z_beta * sqrt(K^2 + z_beta^2 - z_alpha^2)) / (K^2 + z_beta^2)`. Across 3 readers with pairwise correlation `r = 0.5`, `MDD_primary = sqrt(2 / 3) * MDD_reader`.
   - This resolves the rounding note in PR #698: the conservative null-variance formula `(z_alpha + z_beta) * sqrt(DEFF * d / (4 * W))` yields `15.08 pp` (rounding to `15.1`) at `W = 42, d = 0.40`, whereas Connor's exact paired-binary formula yields `14.95 pp` (`<= 15.0 pp`) at `W = 42, d = 0.40` (`12.21 pp` primary at `r = 0.5`), `12.95 pp` (`10.57 pp` primary) at `W = 42, d = 0.30`, and `N_req(0.50) = 209.44` -> `53` worlds (`212` tasks, `MDD_reader = 14.91 pp <= 15.0 pp`) at `d = 0.50`. Resizing triggers when `d > 0.40` and `MDD_reader(42, d) > 0.15`.
6. **Strengthened no-memory pilot gate.** Supersedes the 8-task no-memory pilot check. Each reader now runs the no-memory check (task services only, zero memory tools) on **24 tasks** from 6 pilot-seed worlds (the 12 tasks from the 3 full-pilot worlds plus 12 additional tasks from 3 generator-planned probe worlds; 72 no-memory runs pooled across the 3 readers). `evaluateNoMemoryPilotGate` in [eval/runner/past-chat-actions/resizing.ts](../../eval/runner/past-chat-actions/resizing.ts) requires all four criteria: (a) each reader passes at most 4 of 24 (`<= 16.7%`); (b) pooled across all 3 readers, the exact one-sided 95% Clopper-Pearson upper confidence bound stays strictly below `20%` (at 72 runs, at most 8 of 72 passes gives `19.2% < 20%`); (c) no single task passes without memory on 2 or more readers (any such task is repaired as a guessable distractor); and (d) no task kind (`one-fact`, `two-hop`, `changed-fact`, `constraint`) exceeds `25%` pooled.
7. **Frontier roster update, Stage-0 mechanical smoke gate, keyless selftest, and offline regrade.**
   - **Active models under test.** Replaces `gpt-6.2-sol` with `gemini:gemini-4-neon` alongside `anthropic:claude-opus-5-5` and `particle:particle-1` (following the 2026-12-06 active frontier roster update; the first results table continues to lead with `claude-opus-5-5` and `particle-1` with cost per correct answer, followed by `gemini-4-neon`). `gemini:gemini-4-neon` runs with explicit bounded `maxOutputTokens = 24,576` and per-call reasoning timeout `>= 300s`.
   - **Out-of-family conversation writer.** Because `gemini-4-neon` is now under test, the conversation writer (`simulator`) moves from `gemini-4-neon` to `openai:gpt-6.3-astra` so no tested model family writes the synthetic conversations.
   - **Cross-family judge rule.** Primary grading stays 100% deterministic with no model judge (`judge_check.model_judge: false`). If any future amendment ever introduces a model judge, `assertCrossFamilyJudge` enforces that no model judges its own provider family (no Google model judges `gemini-4-neon`), `particle-1` never judges a counted cell, and any blind model-panel check seats at least 3 distinct provider families excluding the judge's family (keeping Google voters off `gemini-4-neon` sensitivity checks), weights `1.0` per family, requires at least 100 decided items, `kappa >= 0.6`, and at most `15%` `can't tell`, disclosing that it was checked by a model panel rather than people.
   - **Pre-pilot Stage-0 mechanical smoke, keyless selftest, and artifact-only offline regrade.** Before unlocking the pilot or any counted cell, the suite must pass: (a) the keyless planted-bug `--selftest` (`bun eval/runner/past-chat-actions/cli.ts --selftest`, zero network calls) proving clean baselines pass and all eight planted defect classes fail closed; (b) a low-spend Stage-0 mechanical smoke (capped privately in `GST-4414` and the budget ledger, interleaved across `gbrain` and `files` arms) demonstrating at least `50%` unforced `gbrain` memory-tool activation (pooled and per tested model) and strictly below `75%` `files`-arm baseline accuracy, with zero cross-arm contamination and zero leak/confinement errors; and (c) verification via the separate network-disabled artifact-only offline regrader (`bun eval/runner/past-chat-actions/cli.ts regrade --input <run-dir>`, `network_attempts: 0`), which re-runs `checkWorld` and `gradeTask` over saved artifacts and emits `reward.json`, `grading.json`, `stage0-gate.json`, `transcript-audit.json`, and `transcript-audit.md` (5 to 10 highest-signal trials for manual pre-scale inspection).

## Disclosures

gbrain is Garry Tan's own project. Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which
makes particle-1. Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of
Y Combinator. Garry Tan runs Y Combinator.

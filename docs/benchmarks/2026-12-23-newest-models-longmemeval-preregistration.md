# Preregistration: LongMemEval-S on the newest models

Registered 2026-12-23, before any pilot or counted call. Registry: [preregistrations.d/newest-models-longmemeval.json](preregistrations.d/newest-models-longmemeval.json).

LongMemEval-S asks 500 questions about long chat histories, about 48 sessions each. This rerun measures gbrain's newest release against plain Postgres search with today's models. It starts a new series and never shares a table or a trend line with the [December 5 results](2026-12-05-readme-refresh-v060806-longmemeval.md): the models, the judge and gbrain's settings all differ.

## Question

- With today's newest models, do answers built on gbrain's search still beat answers built on plain Postgres search?
- Does the newest release still find the evidence as often as the release before it?

## Public lesson

- **If gbrain leads:** We learned that better models don't make up for a missing session: which five sessions they read still decides the answer. You should spend effort on search before you pay for a bigger model.
- **If it doesn't:** We learned that plain Postgres search is good enough for this kind of question on the newest models. You should start with it.

## Evidence class

Regression check on a public set that gbrain was tuned on. It isn't held-out confirmation.

## Build and data

- **gbrain ("new"):** the newest gbrain release when the counted run starts. A dated amendment adds its tag and commit before the first counted call.
- **gbrain ("previous"):** the release marked stable then, or the one before it if the new release is the stable one.
- **Settings:** gbrain's own defaults (`--gbrain-defaults`), with `balanced` search and result trimming off, which are both defaults. Older runs held four newer defaults at old values, among them the date line on search results. This one doesn't.
- **Data:** LongMemEval-S (cleaned), sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`.
- **Embeddings:** `text-embedding-3-large` at 1,536 dimensions in every arm. (Changed for gbrain before the first counted answer: see the last amendment.) gbrain also reranks, with its default `rerank-3-lite`; plain Postgres doesn't.

## Arms

| Arm | Search | Answers |
|---|---|---|
| `new` | newest gbrain release | all four models |
| `plain` | Postgres full text and vectors, merged by reciprocal rank, no gbrain code; the comparator | all four models |
| `previous` | previous gbrain release | none |

- **Models:** `claude-opus-5-6`, `gemini-4-neon`, `gpt-6.3-astra` and `particle-1`, each on the same questions, once per arm.
- **One search per arm.** All models then read the same five sessions from it.
- **Same dates.** Both arms' sessions go through the same prompt: whole sessions in date order, each with its date, and the question's date. gbrain's own date line stays in its search results and never reaches the model here. So only the choice of sessions differs.
- **Settings:** effort `medium` for Opus, Neon and Astra, and `high`, its default, for particle-1. No temperature where the model takes none. At most 4,096 output tokens.

## Size

1. **Price sample first:** 20 questions across all question types (seed 20261224), arms `new` and `plain`, all four models. It's never counted. Only its cost, errors and served model names are read, not who won.
2. **Rule:** if all 500 questions at the measured price, with the judge check, fit into 85% of what is set aside for this benchmark, all 500 run. The rest is for retries.
3. **Otherwise:** the largest multiple of 50 that fits, drawn across all question types with seed 42 (`longmemeval-newest.ts ids`), the same questions for every arm and model.

The size and the build are added below as a dated amendment before the first counted call. The run never starts larger and stops halfway. If it isn't the full set, the report says so in its first lines.

## Metric and denominator

- **Primary:** for each model, the share of questions answered correctly with `new` minus the share with `plain`, on the questions both arms finished. 95% intervals from 10,000 bootstrap draws over questions, exact McNemar tests, Holm correction over the four models.
- **Second primary:** strict top five, on questions with evidence: every needed session is among the first five. `new` against `plain`, and `new` against `previous`.
- **Failures:** a wrong, empty or cut-off answer counts as wrong. Unfinished answers (a provider error after retries, or a judge reply without a verdict) are listed, and a second comparison counts them as wrong.
- **Also reported:** results by question type, reader cost per correct answer, search cost per question.

## Decision rule

- **gbrain leads on a model** if that model's interval is above zero and its corrected p is below 0.05.
- **The new release searches worse than the previous one** if the interval for strict top five is below zero.
- **What this can detect:** December's 500 questions could show about 4 points per model. With 350 it's about 5. A smaller difference is written as "no difference we could measure".

## What each outcome changes

| If gbrain leads on most models | If it leads on none | If mixed |
|---|---|---|
| gbrain's README shows the new numbers in place of the December ones | the README drops the claim that its search gives better answers here | the README names the models where it helps and where it doesn't |

If the new release searches worse than the previous one, a gbrain issue names the questions it lost, and the report says so in its first lines. If the previous release is as good, the first lines say that too.

## Pilot per arm

The price sample is the pilot. It passes when every response names the model that was asked for, no provider error stays after retries, every judge reply has a verdict, no search skipped its vectors, and gbrain's results were reranked.

## Judge check

- **`gpt-6.3-astra` grades Opus, Neon and particle-1, and `claude-opus-5-6` grades Astra's answers,** with LongMemEval's own grading prompt. No model grades its own family.
- **Both judges grade one shared sample:** 200 answers, 50 for each of Neon and particle-1 in each arm, up to half of them graded wrong (seed 42). The report says how often the two disagree and in which arm's favor.
- **A blind panel labels the same 200.** No model votes on its own family's answers, and OpenAI models don't vote because the main judge is OpenAI's:

| Answers from | Voters |
|---|---|
| `particle-1` | `gemini-4-neon` and `gemini-4-carbon` (sharing one vote), `claude-opus-5-6`, `grok-4.7` |
| `gemini-4-neon` | `claude-opus-5-6`, `grok-4.7`, `muse-spark-1.3` |

It passes for each of the two models with at least 100 items, at least 10 of each label, kappa of at least 0.6, at most 15% "can't tell" and at most 1% failed votes. If it fails, the affected numbers aren't published. Results say "checked by a model panel, not people".

The check runs after the counted run on purpose: it then checks the judge on the answers we publish.

## Interim look

None. The size is fixed before the first counted call.

## Budget

The benchmarks of this series share one fixed spending total. Every paid request is reserved against a private ledger before it's sent. `particle-1` runs only inside a granted window.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Amendments

### 2026-12-23, after the price sample and before any counted call: build, size and price

- **New gbrain:** `v0.60.885.0` (`cd4bc5aa8e69f8582fc33ed39bed84f76e8088c2`), today's newest release. The previous one stays `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`).
- **The price sample passed:** 160 answers to 20 questions, none missing. All 2,312 responses came from the model that was asked for, no call failed, every answer has a verdict, and gbrain's results were reranked. Only cost, errors and model names were read, not who won.
- **Measured price:** $0.71 per question at list prices, for both systems, all four models, the judge and the three searches. Of that, answers by GPT-6.3 Astra take $0.30, by Claude Opus 5.6 $0.21, by Gemini 4 Neon $0.12 and by particle-1 less than $0.01.
- **Size: 350 of the 500 questions,** the largest multiple of 50 that fits the rule. They're the output of `longmemeval-newest.ts ids 350 42`, sha256 `a127972ccc210f4bb7121d00ba7f93ed9f147e834a420ed127caa83dfa33edca`. 16 of the sample's 20 questions are among them; they're answered again, and the sample's answers don't count.
- **The mix differs from the full set.** The draw takes 66 questions from each of the four large types, all 56 about what the assistant said and all 30 about preferences. So the main number isn't a score on the full 500 questions. The report also gives each type, and an average weighted by the full set's mix.

### 2026-12-23, before the first counted answer: gbrain uses its own embedding model

- **What changes:** both gbrain releases search with `voyage-4` at 1,024 dimensions, the embedding model gbrain ships with, and rerank with `rerank-3-lite` as before. Plain Postgres keeps `text-embedding-3-large`. So `new`, `previous` and all answers now measure gbrain as it ships. The report's first lines name both embedding models.
- **Why:** this plan had put gbrain on Postgres's embedding model, which isn't what people get. The price sample ran that way too.
- **A side result stays:** the first searches, on the same 350 questions with `text-embedding-3-large` in all three arms, had already started. They finish and are reported as found conversations only, without answers. They show how much of a difference comes from the embedding model and how much from gbrain. No answer is built on them, and they don't decide anything.
- **What was known when this was written:** nobody had looked at any result of those searches, only at how many were done.
- **Unchanged:** the questions, models, judges, metrics, decision rules and size. `voyage-4` costs less per token than `text-embedding-3-large`, so the size rule still holds.

### 2026-12-24, before any search with it and before the first counted answer: plain Postgres with gbrain's reranker

gbrain reranks what it finds and plain Postgres doesn't, so part of gbrain's lead may come from the reranker alone. This adds plain Postgres with the same reranker, search only.

- **What runs:** Postgres's saved list for each of the 350 questions goes through `rerank-3-lite`, the reranker gbrain uses by default. It reorders the first 25, the depth of gbrain's default `balanced` mode (`reranker_top_n_in`). gbrain's 25 are passages, often several from one session. Postgres's 25 are different sessions, so Postgres gets the deeper pool.
- **What the reranker reads, in the main version:** each session whole, as Postgres stores it. The longest has about 32,000 characters, which fits the model's 32,000-token limit, so nothing is cut. gbrain hands over passages, because that's what it stores.
- **A second version, always reported beside it:** the same 25 sessions split into passages of at most 2,000 characters, each session counted by its best passage. It shows whether whole sessions put the reranker at a disadvantage.
- **Measure:** strict top five on the questions with evidence, as in the second primary metric: `new` against Postgres with the reranker, and Postgres with against without it. 95% intervals from 10,000 bootstrap draws and exact McNemar tests.
- **What the report says:** its first lines name what each side had (embeddings, reranker, fact extraction, tools). They also say how much of gbrain's lead in finding the right sessions is left once Postgres has the reranker, even if that's nothing. That number comes from the main version. If the passage version finds more, the first lines give that one too.
- **If the lead's interval no longer stays above zero** in either version, the report says that a reranker on plain Postgres finds as much here, as far as this run can tell.
- **No answers are built on it.** The answers compare gbrain as it ships with Postgres without a reranker, as planned, and the report says so.
- **A failed call** is tried again. A question that still has no result counts as not found and is named.
- **What was known when this was written:** the searches of all arms were finished, and gbrain's strict top five had been read (96.3% for both releases). Nobody had run Postgres's lists through a reranker.
- **Command:** `longmemeval-newest.ts rerank <Postgres's rows> <folder> whole`, then the same with `parts`.

### 2026-12-24, before the first counted answer: answers to 250 questions

- **Size: 250 questions get answers,** not 350. Part of what was set aside for this benchmark went to another one, and 250 is now the largest multiple of 50 that fits the rule. They're the output of `longmemeval-newest.ts ids 250 42`, sha256 `58b5c47e3e16382c751f5fd56019d76be664215be50175a217352a0cd008bda9`, and all of them are among the 350 already searched.
- **The searches stay as they are:** strict top five is measured on all 350 questions, the reranker test above included.
- **The mix:** 44 questions of each type and all 30 about preferences. 13 of the 250 have no answer in the chats. The report still gives each type and an average weighted by the full set's mix.
- **What this can detect:** about 6 points per model instead of 5. A smaller difference is written as "no difference we could measure".
- **What was known when this was written:** the searches had been read, but no counted answer exists.

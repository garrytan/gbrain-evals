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
- **Embeddings:** `text-embedding-3-large` at 1,536 dimensions in every arm. gbrain also reranks, with its default `rerank-3-lite`; plain Postgres doesn't.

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

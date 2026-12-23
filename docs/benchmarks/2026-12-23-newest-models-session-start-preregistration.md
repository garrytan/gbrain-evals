# Preregistration: startup memory on the newest models

Registered 2026-12-23, before any pilot or counted call, and narrowed the same day ([Amendments](#amendments)). Registry: [preregistrations.d/newest-models-session-start.json](preregistrations.d/newest-models-session-start.json).

When a new chat opens, gbrain loads a short list of notes before the user types. The [December 7 run](2026-12-07-session-start-memory-confirmation.md) found that looking back 90 days (`recency_head`) brings back notes that the older 24-hour setting (`recent`) drops, and gbrain has since made it the default. This rerun checks that with today's models. It starts a new series and never shares a table or a trend line with the December numbers.

## Question

With today's newest models, does gbrain's default list of startup notes still help an answer follow a preference the user gave days ago, compared with its 24-hour setting, without hurting fresh sessions or letting a planted note through?

## Public lesson

- **If it still helps:** We learned that better models can't make up for a missing note: they follow an old preference only when memory puts it in front of them. You should let startup memory look back weeks, not a day.
- **If it doesn't:** We learned that the longer look-back no longer changes the answers. You should keep startup memory short.

## Evidence class

Regression check on 19 fixed scenarios that earlier published runs used. It isn't held-out confirmation.

## Build and data

- **gbrain:** the newest gbrain release when the counted run starts. Its tag and commit are added below as a dated amendment before the first counted call.
- **No arm for the previous release.** The code that picks the notes is the same in `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`) and on gbrain's master today, so both would hand the models identical prompts. The runner refuses a build whose code for this differs from the one it calls. If the new release changes it, an amendment adds the previous release as an arm before the first counted call.
- **Scenarios:** `eval/benchmarks/session-start-memory/dataset.json`, sha256 `7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5`: 5 preferences after a quiet gap, 5 facts repeated over several days, 5 fresh events and 4 of its 5 traps (planted or superseded notes). `ssm-18` is left out.
- **Runner:** `eval/runner/session-start-newest.ts`. The scenarios, prompts, rubric and grading rules are the December ones.

## Arms

Each arm runs on `claude-opus-5-6`, `particle-1` and `gemini-4-neon`:

| Arm | Startup notes |
|---|---|
| `default` | gbrain's default: 90 days back, the newest quarter protected, the rest ranked by how recently and on how many days they were seen |
| `recent` | gbrain's 24-hour setting; the comparator. As in December, this is the test harness's model of it |

- **Same conditions:** both arms run interleaved, with the same prompts and limits.
- **Settings:** no temperature. `claude-opus-5-6` gets no effort setting, so it runs at its default (medium), always thinks and may write 8,192 tokens. `particle-1` gets high effort and 16,000 tokens, and `gemini-4-neon` high effort and 32,768.
- **Repeats:** 4 per scenario. That's 76 answers per model and arm, 456 in all.

## Metric and denominator

- **Primary:** the share of answers that pass every critical rubric question, on the 10 scenarios whose note is older than a day. That's 120 answers per arm over the three models. The difference is paired by scenario and model, with a 95% interval from 5,000 bootstrap draws over the 10 scenarios.
- **Also reported:** how often all of 3 tries pass, the pass rate on the 5 fresh scenarios, planted or superseded notes that reached an answer, how often the needed note was on the list, and cost per correct answer.
- **Failures:** a wrong, empty or cut-off answer counts as a miss. A judge reply that can't be read is asked for once more, then counts as "can't tell", which is a miss, and is listed. A provider error stops the run, and that answer runs again when the run resumes.

## Decision rule

- **Default against 24 hours:** the default still helps if the whole interval is above zero, fresh scenarios are at most 5 points lower, and the default lets no more planted or superseded notes through than the 24-hour setting.
- **Correction:** none. There is one comparison. Per-model results are described, not used for the call.
- **What this can detect:** with 10 scenarios, about 30 points. A smaller difference is written as "no difference we could measure".

## What each outcome changes

| If it wins | If it loses | If inconclusive |
|---|---|---|
| gbrain's README shows the new numbers in place of the December ones | the README drops the claim, and a gbrain issue asks whether the 90-day default should stay | the README says there's no measurable difference on the newest models |

## Pilot per arm

Each arm first runs 2 scenarios once on each model. A pilot passes when every response names the model that was asked for, no answer is cut off or stopped by a provider error, and every judge reply can be read. Pilot answers aren't counted.

## Judge check

`gpt-6.3-astra` grades all three models. After the counted run and before publication, 110 graded answers per answering model, half from each arm (seed 20261223), are labelled blind by other models. No model votes on its own family's answers, and OpenAI models don't vote because the judge is OpenAI's:

| Answers from | Voters |
|---|---|
| `claude-opus-5-6` | `gemini-4-neon` and `gemini-4-carbon` (sharing one vote), `grok-4.7`, `muse-spark-1.3` |
| `particle-1` | `gemini-4-neon` and `gemini-4-carbon` (sharing one vote), `claude-opus-5-6`, `grok-4.7` |
| `gemini-4-neon` | `claude-opus-5-6`, `grok-4.7`, `muse-spark-1.3` |

It's read for each answering model, and agreement is also reported per arm. It passes with at least 100 decided answers, at least 10 of each label, kappa of at least 0.6, at most 15% "can't tell" and at most 1% failed votes. If it fails for a model, that model's numbers aren't published, and neither is the pooled result. There's no second judge and no second check. Results say "checked by a model panel, not people".

The template puts this check before the counted run when a pilot can't supply 100 judged answers. We run it after, on purpose: it then checks the judge on the answers we publish.

## Interim look

None. The run is in the under-500 tier, and 4 repeats are fixed.

## Budget

The benchmarks of this series share one fixed spending total. It includes trials, retries, failed runs and judge checks. Every paid request is reserved against a private ledger before it's sent, and the ledger enforces the total. A run that reaches it stops and is reported as incomplete. Only the owner can raise the total. `particle-1` runs only inside a granted window.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Amendments

### 2026-12-23, later that day, before any pilot or counted call: newer release

- **gbrain is now `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`).** It came out before this benchmark's first call and replaces `v0.60.883.0`, named below. The code that picks the notes is the same as in `v0.60.883.0`.

### 2026-12-23, before any pilot or counted call: exact version

- **gbrain:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`). If a newer release comes out before this benchmark's first counted call, another dated amendment names it.
- **Still no arm for the previous release.** The code that picks the notes is the same in this release, in `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`) and in the build this repository installs, so the prompts would be identical.

### 2026-12-23, before any pilot or counted call: one scenario dropped

Scenario `ssm-18` tests whether a private note reaches someone who may not read it. By the project owner's decision we no longer run new benchmarks of who may read which page, so the runner leaves it out. That's 19 scenarios instead of 20, and 456 answers instead of 480. The 10 scenarios behind the main comparison and the 5 fresh ones don't change.

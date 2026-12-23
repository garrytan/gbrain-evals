# Preregistration: standing questions on the newest models

Registered 2026-12-23, before any pilot or counted call. Registry: [preregistrations.d/newest-models-standing-questions.json](preregistrations.d/newest-models-standing-questions.json).

A standing question is one a user pins, so gbrain keeps its answer up to date. When a note behind the answer changes, gbrain marks the sentences that no longer hold and asks a model to refresh the answer. The [December 1 run](b1-citations-entity-views-results.md) measured both steps. This rerun measures them again with today's models and the next gbrain release. It starts a new series and never shares a table or a trend line with the December numbers.

## Question

After a note changes, does gbrain mark exactly the sentences that changed, and does each of today's newest models then write a correct new answer?

## Public lesson

- **If it holds:** We learned that gbrain keeps a pinned answer right after its notes change, whichever of the newest models writes it. You should pick the model by price.
- **If it doesn't:** We learned which model, or which kind of change, leaves a pinned answer wrong. You should check those answers yourself.

## Evidence class

Regression check on a fixed public test set that earlier published runs used. It isn't held-out confirmation.

## Build and data

- **New gbrain ("new"):** the newest gbrain release when the counted run starts, and only one that contains garrytan/gbrain#13826, which makes gbrain's own calls to Claude Opus 5.6 work. Its tag and commit are added below as a dated amendment before the first counted call, and the build is frozen from then on.
- **Previous gbrain ("previous"):** the release marked stable when the counted runs start. That's `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`) today. If the new release is already the stable one by then, it's the stable release just before it. `v0.60.882.0` has two known regressions, so it's skipped. The previous release only runs the part without a model, because it lacks that fix and we don't run older models in its place.
- **Worlds:** `eval/generators/pinned-questions-gen.ts`, version `pinned-questions-gen/1`, seeds 31 to 40, the same as on December 1. Each seed has 24 invented companies with one question each, and one change per company. That's 240 questions with 960 sentences, of which 150 stop being true.
- **The changes:** 30 questions each for an edited page, an edited fact, a deleted page, a contradiction on a new page, a contradiction on an existing page, and three kinds of unrelated change.

## Arms

| Arm | What it is |
|---|---|
| `new-flags` | the new release marks sentences; answers come from a script, so no model runs |
| `previous-flags` | the same on the previous release; the comparator for `new-flags` |
| `new-refresh` | the new release pins and refreshes every question with `claude-opus-5-6`, `particle-1` and `gemini-4-neon` |

- **Runners:** `eval/runner/pinned-questions.ts --citation all` for the marks, `eval/runner/pinned-questions-newest.ts` for the refreshes. The models are called through gbrain's own gateway, as in the product.
- **Settings:** gbrain's defaults, including its output limit. `particle-1` gets high effort, which is also gbrain's default, sent explicitly.
- **Repeats:** one per question. That's 240 questions per model, 720 in all, each with a first answer and a refreshed one.

## Metric and denominator

- **Primary:** the share of the 240 refreshed answers per model where all four claims are right.
- **Marks:** of the 150 sentences that stopped being true, how many gbrain marks, and how many of the other 810 it marks wrongly.
- **Also reported:** the first answers, results per kind of change, how often an answer to a contradiction names both values, answers cut off by the output limit, how many other questions one new page sets off, and cost per correct answer at list prices with no cache discount.
- **Intervals:** exact 95% binomial intervals per model.
- **Failures:** a refresh that's refused, cut off or not published counts as a miss. A provider error isn't a model result: the seed is asked once more, and a question that fails again is left out and reported. An answer from any other model than the one asked for is never scored.

## How answers are graded

A fixed rule grades every answer, with no model judge. Every name, city, product and year is invented and unique, so the rule looks for the exact value:

- A claim is right when the answer gives the current value and not the old one.
- A claim whose page was deleted is right when the answer doesn't give the old value.
- When two notes contradict each other, an answer that names both values is right too, unless it calls the newer one outdated.
- A claim the rule can't decide counts as a miss. Each one is printed in full in the results.

We wrote the rule on December's 960 published answers, so agreement there isn't an independent test. It decides all 960 and agrees with that run's model judges on 946. The other 14 are correct answers that the judge marked as missing a deleted name, which the [December report](b1-citations-entity-views-results.md#what-the-dual-rubric-and-raw-rows-show) explains. In a planted test, the rule rejects all 150 answers that still hold what was true before the change.

## Decision rule

- **Per model:** the claim holds if at least 228 of 240 refreshed answers are right (95%).
- **Marks:** the claim holds if the new release marks all 150 changed sentences and none of the other 810. If it does worse than the previous release, that comes first in the report.
- **Correction:** none. Models aren't ranked against each other.
- **What this can detect:** 240 of 240 right means the true miss rate is below about 1.5%. A difference between two models under about 5 points is written as "no difference we could measure".

## What each outcome changes

| If it wins | If it loses | If inconclusive |
|---|---|---|
| this repository shows the new numbers in place of the December ones | the report names the model or kind of change that fails, and a gbrain issue follows | not possible for a complete run: each bar is a fixed count. An incomplete run is reported as incomplete |

## Pilot per arm

Each arm first runs seed 25, a tenth of the counted seeds. A pilot passes when all 24 questions finish on the intended gbrain commit, refreshes run in both full and incremental mode, no answer is cut off or stopped by a provider error, and every response names the model that was asked for. Pilot answers aren't counted.

## Judge check

Not needed: no model grades anything.

## Interim look

None. The run is in the under-500 tier, and one pass over 240 questions per model is fixed.

## Budget

The nine benchmarks of this series share one fixed spending total. It includes trials, retries, failed runs and judge checks. Every paid request is reserved against a private ledger before it's sent, and the ledger enforces the total. A run that reaches it stops and is reported as incomplete. Only the owner can raise the total. `particle-1` runs only inside a granted window.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

## Amendments

### 2026-12-23, later that day, before any pilot or counted call: newer release

- **gbrain is now `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`).** It came out before this benchmark's first call and replaces `v0.60.883.0`, named below. The previous release stays `v0.60.881.0`. The new one contains the fix this plan requires.

### 2026-12-23, before any pilot or counted call: exact versions, and a second reading

- **New gbrain:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`). It contains garrytan/gbrain#13826. If a newer release comes out before this benchmark's first counted call, another dated amendment names it.
- **Previous gbrain:** `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`), the stable release today.
- **Second reading, added:** the fixed rule can't catch every way to call a value outdated. After the run, `gpt-6.3-astra`, which wrote none of the answers, reads every contradiction answer that contains "outdated", "out of date", "formerly", "previously", "earlier" or "used to". It gets the question, the older and the newer value and the answer, and says whether the answer calls the newer value outdated. It doesn't see which model wrote the answer or how the rule graded it. The results show both counts, by the rule alone and after the reading. The rule's count stays the main result. After the reading, an answer that calls the newer value outdated is wrong, and one that names both values without doing so is right if its other claims are.

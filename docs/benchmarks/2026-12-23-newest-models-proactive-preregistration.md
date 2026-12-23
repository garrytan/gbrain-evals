# Preregistration: proactive loading on the newest models

Registered 2026-12-23, before any pilot or counted call. Registry: [preregistrations.d/newest-models-proactive.json](preregistrations.d/newest-models-proactive.json).

Proactive loading puts pointers to the right pages into the conversation before the agent searches. The [December 10 study](2026-12-10-inventory-proactive-v060833.md) compared ways to deliver those pointers on one gbrain build, and gbrain has since made the best one its default. This rerun asks whether it still pays off with today's models. It starts a new series and never shares a table or a trend line with the December numbers.

## Question

With today's newest models, does an agent with gbrain's proactive loading answer inventory questions as completely as one without it, with fewer tool calls and at a lower cost? Is the new release any worse at this than the release before it?

## Public lesson

- **If it still pays off:** We learned that pointing an agent to the right page before it searches saves money even on the newest models. You should leave proactive loading on.
- **If it doesn't:** We learned that the newest models find the right page on their own about as cheaply. You should measure before paying for pointers.

## Evidence class

Regression check on a fixed public test set that earlier published runs used. It isn't held-out confirmation.

## Build and data

- **New gbrain ("new"):** the newest gbrain release when the counted run starts. Its tag and commit are added below as a dated amendment before the first counted call, and the build is frozen from then on.
- **Previous gbrain ("previous"):** the release marked stable when the counted runs start. That's `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`) today. If the new release is already the stable one by then, it's the stable release just before it. `v0.60.882.0` has two known regressions, so it's skipped, and the stable release before it is used instead. The amendment names the exact commit.
- **Test set:** the 142-page synthetic Harbor Operations brain, seed `20261208`, digest `7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444`. A session is three questions in one conversation, and each needs a complete list.
- **gbrain-evals commit:** recorded in every run's manifest, and the same for every arm.

## Arms

Each arm runs on `claude-opus-5-6`, `particle-1` and `gemini-4-neon`:

| Arm | What it is |
|---|---|
| `new-on` | the new release with proactive loading as it ships |
| `new-off` | the new release with the same tools and no pointers; the baseline |
| `previous-on` | the previous release with proactive loading as it ships |

- **Same conditions:** all arms run at the same time, one process per build, with the same prompts, tools and limits (12 turns per question).
- **Settings:** the runner's own, with no temperature. `claude-opus-5-6` gets no effort setting, so it runs at its default (medium), always thinks and may write 8,192 tokens per call. `particle-1` gets high effort and 16,000 tokens, and `gemini-4-neon` high effort and 32,768.
- **Repeats:** 10 sessions per model and arm. That's 30 questions per model and arm, 270 in all.

## Metric and denominator

- **Primary:** cost per session at list prices, paired by model and repeat (30 pairs over the three models). It only counts as a win if accuracy holds, as defined below.
- **Accuracy:** the share of questions answered exactly: every item, no extra ones, and the right count or pairing. Scored by code, with no model judge.
- **Also reported:** tool calls per question, how often the first call opens the right page, cost per correct answer, and how often the cached start of the prompt changed.
- **Intervals:** 95% percentile bootstrap over pairs (10,000 draws, fixed seed).
- **Failures:** a turn-limit stop, a refusal, a missing submission or a wrong answer counts as a miss. A provider or harness error stops the run. That session is kept in a separate file, isn't scored and runs again from its start when the run resumes.

## Decision rule

- **On against off, new release (primary):** proactive loading pays off if the whole interval for cost per session is below zero, and exact answers are at most 5 points lower.
- **New against previous (secondary):** the new release is worse if the interval for cost per session is above zero, or the interval for exact answers is below zero.
- **Correction:** Holm across the two cost comparisons. Per-model results are described, not used for the call.
- **What this can detect:** in the December run the cost difference between on and off over 30 pairs had a 95% interval about 10 cents wide, so savings under about 5 cents a session are written as "no difference we could measure". 90 questions per arm can't show accuracy differences under about 10 points.

## What each outcome changes

| If it wins | If it loses | If inconclusive |
|---|---|---|
| the README shows the new saving in place of the December one | the README stops claiming a saving, and a gbrain issue asks whether it should stay on by default | the README says there's no measurable difference on the newest models |

## Pilot per arm

Each arm first runs one session per model, a tenth of its sessions. A pilot passes when the manifest names the intended gbrain commit, the pointers reach the first call in both `on` arms and don't in `new-off`, no session stops on a provider or harness error, and every response names the model that was asked for. Pilot sessions aren't counted.

## Judge check

Not needed: no model grades anything.

## Interim look

None. The run is in the under-500 tier, and 10 sessions per model and arm is fixed.

## Budget

The nine benchmarks of this series share one fixed spending total. It includes trials, retries, failed runs and judge checks. Every paid request is reserved against a private ledger before it's sent, and the ledger enforces the total. A run that reaches it stops and is reported as incomplete. Only the owner can raise the total. `particle-1` runs only inside a granted window.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

## Amendments

### 2026-12-23, after the second pilot and before any counted call: the right list under a wrong field name

- **What happened:** in the second pilot, particle-1 finished every session, but in seven of its nine answers it put its lists under field names the answer tool doesn't have, such as `ids_applicable` for `ids`, or left the list out. Opus 5.6 and Gemini 4 Neon always used the right names. The scorer looks only at the tool's own names, so it counted those lists as missing.
- **The change:** every answer is also scored by its content. A missing field is filled from another field that has the right shape (a list of names, a number, a set of pairs, or a list of bulletins with priorities), but only when exactly one such field was handed in. A list sent as JSON text is read as a list. The list still has to be exactly right, and a list that was never handed in is still a miss. The rule is code (`versions.ts report --by-content`) and is the same for every model and arm.
- **Which count decides:** the count by content decides the accuracy half of the decision rule, because the question is whether the agent found the complete list. The report shows the strict count beside it, for every arm.
- **What we knew when we chose this:** the pilot answers only. On the new release particle-1 goes from 0 to 2 of 3 with proactive loading and from 2 to 3 of 3 without it, and on the previous release from 0 to 2 of 3. The two still wrong had no list at all. Nothing changes for the other two models.
- **The run itself doesn't change:** same prompts, tools and limits. Only the reading of saved answers is new, so this pilot stands.

### 2026-12-23, after the first pilot and before any counted call: earlier thinking on Opus 5.6

- **What happened:** in the first pilot, Opus 5.6 stopped with a 400 error at the second question in both `on` arms. gbrain adds its pointers to the newest message and takes them out again on the next request. Opus 5.6 ties its thinking to the text before it and refuses a request where that text has changed. particle-1 and Gemini 4 Neon finished their pilot sessions.
- **The change:** every Opus 5.6 request, in all three arms, now asks Anthropic to drop such earlier thinking instead of refusing (`prefix_mismatch_behavior: "drop_block"`, with adaptive thinking, which is already the default). OpenClaw, the agent host gbrain's proactive loading is built for, sends the same setting when it uses an Anthropic API key.
- **Why it's fair:** the arms get identical settings. Losing earlier thinking is part of what proactive loading costs on this model, so it shows up in the arms that have it. We report how many thinking blocks were dropped in each arm.
- **The first pilot's sessions aren't counted,** and every arm runs its pilot again.

### 2026-12-23, later that day, before any pilot or counted call: newer release

- **gbrain is now `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`).** It came out before this benchmark's first call and replaces `v0.60.883.0`, named below. The previous release stays `v0.60.881.0`.

### 2026-12-23, before any pilot or counted call: exact versions

- **New gbrain:** `v0.60.883.0` (`d3c2ea076ef33c917593755e50dbc39cfc6e6eb2`). If a newer release comes out before this benchmark's first counted call, another dated amendment names it.
- **Previous gbrain:** `v0.60.881.0` (`28a0997f0088a873aaffc1d2b313d2133274f5de`), the stable release today.

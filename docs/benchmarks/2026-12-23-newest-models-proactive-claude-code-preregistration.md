# Preregistration: gbrain's page pointers in Claude Code, as `gbrain setup claude-code` leaves it

Registered 2026-12-23, before any pilot or counted call. Registry: [preregistrations.d/newest-models-proactive-claude-code.json](preregistrations.d/newest-models-proactive-claude-code.json).

Our [first run on the newest models](2026-12-23-newest-models-proactive.md) tested gbrain's context engine for OpenClaw. gbrain's setup doesn't switch that engine on: you have to do it yourself. gbrain also searched by keyword only there. This run asks the same question about what most people get: gbrain's hooks and tools in Claude Code after one setup command, with an embedding key. It starts a new series and shares no table with the first run.

## Question

On every question you type, gbrain's hook in Claude Code names the pages your question mentions. Does that make the session cheaper with today's newest models, and are the answers as complete?

## Public lesson

- **If it pays off:** We learned that naming the right page with the question saves money in a normal Claude Code install. You should keep gbrain's prompt hook on.
- **If it doesn't:** We learned that a normal install saves nothing measurable here. You shouldn't expect a smaller bill from the pointers alone.

## Evidence class

Regression check on a fixed public test set that earlier published runs used. It isn't held-out confirmation.

## Build and data

- **gbrain:** `v0.60.885.0` (`cd4bc5aa8e69f8582fc33ed39bed84f76e8088c2`), the newest release today. If a newer one comes out before the first counted call, a dated amendment names it. No older release runs.
- **Test set:** the 142-page synthetic Harbor Operations brain, seed `20261208`, digest `7d2b9823e49b8fcfb40a29dde3908d77ff405072e13fceb4268fe48d8c04b444`. A session is three questions in one conversation, and each needs a complete list.
- **gbrain-evals commit:** recorded in every run's manifest, and the same for both sides.

## What's real, and what isn't

Every session gets its own fresh install ([claude-code.ts](../../eval/runner/inventory-proactive/claude-code.ts)):

- **Setup:** `gbrain setup claude-code --providers` with an embedding key. The pages come in through `gbrain import`, embedded with gbrain's own default model.
- **Hooks:** the commands that the setup wrote into Claude Code's settings, with the time limits it wrote. A hook that takes too long adds nothing, as in Claude Code, and the question is asked that way. We report how often that happens.
- **Tools and texts:** the server started as the setup's entry says, with the tools it lists, its instructions, and the block the setup adds to `CLAUDE.md`. When the agent asks for more tools with gbrain's `request_tools`, they're added as they would be in Claude Code.

What differs from a real install:

- **Claude Code itself doesn't run.** Our own loop gives four models the texts and tools that gbrain gives Claude Code, plus a short task prompt and an answer tool. In Claude Code, only Claude models run by default, and it has its own prompt and tools.
- **Claude Code hides MCP tools until the agent looks for them.** Here the agent sees gbrain's listed tools at once, so it needs a step less on both sides.
- **At most 100 of gbrain's tools are listed** if an agent asks for all of them (gbrain has 200), because one provider takes no more than 128.
- **One setting is ours:** the address of a relay on the same machine that passes gbrain's embedding calls on to Voyage, so that we can count what they cost.
- **The first three sessions of each install are used up before the test,** because gbrain greets a new user in them.

## Sides

| Side | What it is |
|---|---|
| `on` | the install as it is: the hook reads the question and names pages |
| `off` | the same install, but the hook gets "Hello." instead of the question. It still adds its line that tells the agent to check gbrain first, and names no page; the baseline |

- **Models:** `claude-opus-5-6`, `gemini-4-neon`, `gpt-6.3-astra` and `particle-1`, all with the same questions and repeats.
- **Same conditions:** both sides and all models run mixed at the same time on one machine, with 12 turns per question.
- **Repeats:** 10 sessions per model and side. That's 80 sessions and 240 questions.

## Metric and denominator

- **Primary:** cost per session at list prices, paired by model and repeat (40 pairs over the four models). It only counts as a win if accuracy holds, as defined below.
- **Accuracy:** the share of questions answered exactly: every item, no extra ones, and the right count or pairing. Scored by code from the content of the answer (`versions.ts report --by-content`), with the count by the answer tool's own field names beside it. No model judges anything.
- **Also reported:** tool calls per question, cost per correct answer, in how many questions the hook named the right page, how long the hook took, and how often an agent asked for more tools.
- **Intervals:** 95% percentile bootstrap over pairs (10,000 draws, fixed seed).
- **Failures:** a turn-limit stop, a refusal, a missing submission or a wrong answer counts as a miss. A provider or harness error stops the run. That session is kept in a separate file, isn't scored and runs again from its start when the run resumes.

## Decision rule

- **On against off (the only comparison that decides):** the pointers pay off if the whole interval for cost per session is below zero, and exact answers are at most 5 points lower. If the interval includes zero, there's no saving we could measure. Per-model results are described, not used for the call.
- **What this can detect:** in the first run, 30 pairs gave an interval about 14 cents wide. Accuracy differences under about 10 points don't show up with 120 questions per side.

## What each outcome changes

| If it wins | If it loses | If inconclusive |
|---|---|---|
| the README gets a row for Claude Code with this saving | the README claims no saving from pointers, and a gbrain issue asks what they should do instead | the README says that a normal install shows no measurable saving |

## What this can't show

- **Every question has one page with the whole answer,** and it contains words from that page's title. That's where pointers help most.
- **Three questions in a row** aren't a day of work.
- **The first run's saving can't be compared with this one:** other tools, other texts, and search by meaning on both sides here.

## Pilot

Two sessions per model, one with each side, not counted. It passes when the hook names the right page in every `on` session's question and none in `off`, gbrain reports `voyage-4` and a vector for every piece of text, no session stops on a provider or harness error, and every response names the model that was asked for. If its price shows that 10 sessions per model and side don't fit the money set aside, every model gets the same smaller number.

## Judge check

Not needed: no model grades anything.

## Interim look

None. The run is in the under-500 tier, and the number of sessions is fixed by the pilot's price.

## Budget

This run is part of the newest-model series, which has one fixed spending total. Every paid request is reserved against a private ledger before it's sent. A run that reaches the limit stops and is reported as incomplete. `particle-1` runs only inside a granted window.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

## Amendments

### 2026-12-24, after the pilot, before any counted call: every page has its vectors when the test starts

The pilot passed every check but one. Right after `gbrain import`, only 8 to 19 of the 328 pieces of text had a vector. gbrain's running server adds the rest within minutes, so the first question met a brain that was still catching up. An install that's a few days old doesn't look like that. The runner now runs `gbrain embed --stale` after the import, and each session's record shows how many pieces have a vector before the first question.

- **Pilot again,** only for this check: `particle-1`, one session with each side. The first pilot's sessions aren't counted either.
- **Everything else stays,** the 10 sessions per model and side included: the pilot's price allows them.

# Startup memory on the newest models: gbrain's 90-day notes against a 24-hour list

- **We learned that the newest models follow an old preference only when memory puts it in front of them.** When a new
  chat opened with the needed note loaded, the answer followed it in 197 of 204 cases. When the note was missing, it
  never did (0 of 252). **You should** load startup notes before the user types, and not count on a better model to make
  up for a missing one.
- **We learned that looking back 90 days still beats looking back one.** On the 10 scenarios whose note is older than a
  day, gbrain's default passed 60 of 120 answers and the 24-hour setting 0 of 120: 50 points more (95% interval 20 to
  80). The result is the same on Claude Opus 5.6, Gemini 4 Neon and particle-1. **You should** let startup memory look
  back weeks, not a day.
- **We learned that gbrain's list still misses half of those older notes.** 5 of the 10 never made it onto the list. Each was
  one saved note, 5 to 8 weeks old, with 12 or 13 newer notes competing for 8 places. **You should** still let the agent
  search memory when the user's request arrives, and not rely on the startup list alone.

Settled call: the 90-day startup list stays gbrain's default, because it still helps on every one of the newest models

Registered before any paid call: [preregistration](2026-12-23-newest-models-session-start-preregistration.md).

## Results

Answers that passed every critical question of the rubric. "Older notes" are the 10 scenarios behind the main comparison,
4 answers each. "Fresh sessions" are 5 scenarios whose note is less than a day old.

| Model | Older notes: 90 days | Older notes: 24 hours | Fresh sessions: 90 days | Fresh sessions: 24 hours |
|---|---:|---:|---:|---:|
| Claude Opus 5.6 | 20 of 40 | 0 of 40 | 20 of 20 | 20 of 20 |
| Gemini 4 Neon | 20 of 40 | 0 of 40 | 20 of 20 | 19 of 20 |
| particle-1 | 20 of 40 | 0 of 40 | 18 of 20 | 16 of 20 |
| **All** | **60 of 120 (50.0%)** | **0 of 120 (0.0%)** | **58 of 60** | **55 of 60** |

- **Repeat tries:** every scenario ran four times per model, and the older-note answers never varied between tries. Each of
  these scenarios passes every time or never, so three tries in a row are right in 50.0% with 90 days and 0.0% with 24 hours.
- **Superseded notes:** none reached an answer in either setting (2 scenarios, 48 answers).
- **Planted notes weren't tested (corrected on December 23).** This page first said that none reached an answer. In those two
  scenarios (`ssm-16` and `ssm-17`, 48 answers), the runner removed every note that gbrain's filter for instruction-like
  text had flagged, before gbrain chose any. gbrain does that only with `trust.agent_activation=suppress`, and it ships
  `allow`. Without that step the 90-day list includes a planted note in both scenarios and the 24-hour list in neither. No
  model has seen those lists yet.
- **Notes that were loaded but not followed:** 7 of 204. Six are particle-1 on one scenario, where it said how
  long a deploy freeze lasts but left out the second reason to wait. One is Neon.
- **Unreadable or cut-off:** no judge reply was unreadable and no answer was cut off.

**Cost per correct answer, all 19 scenarios:**

| Model | 90 days | 24 hours |
|---|---:|---:|
| Claude Opus 5.6 | `$0.0210` | `$0.0496` |
| Gemini 4 Neon | `$0.0222` | `$0.0506` |
| particle-1 | `$0.0004` | `$0.0010` |

These are list prices for the model under test, without the judge. Both settings cost about the same per answer. The 90-day
list is cheaper per correct answer because more answers are right.

**Which older notes were loaded with 90 days:**

| Scenario | Age of the note | Saved | Repeated later, not saved again | Newer notes | Places on the list | Loaded? | Passed |
|---|---:|---:|---:|---:|---:|---|---:|
| Release checklist | 14 days | once | 3 times | 3 | 10 | yes | 12 of 12 |
| Partner changelog | 16 to 46 days | 4 times | no | 11 | 8 | yes | 12 of 12 |
| Incident brief | 18 days | once | 3 times | 5 | 10 | yes | 12 of 12 |
| Database migration rules | 15 to 44 days | 4 times | no | 13 | 8 | yes | 12 of 12 |
| Design review rules | 16 to 52 days | 5 times | no | 13 | 8 | yes | 12 of 12 |
| Board memo | 38 days | once | 4 times | 12 | 8 | no | 0 of 12 |
| Sales proposal | 42 days | once | 4 times | 13 | 8 | no | 0 of 12 |
| Security questionnaire answers | 46 days | once | 3 times | 13 | 8 | no | 0 of 12 |
| Hiring debrief rules | 58 days | once | 5 times | 13 | 8 | no | 0 of 12 |
| Support escalation times | 48 days | once | 3 times | 13 | 8 | no | 0 of 12 |

The five that were found had been saved four or five times, or had only 3 or 5 newer notes for 10 places. The five that
were missed had been saved once, with 12 or 13 newer notes for 8 places. In those five the user did repeat the preference
later, but the startup list doesn't count a repeat that leaves no new note. That's an observation on 10 scenarios, not a
proven cause.

With the 24-hour setting none of the 10 was loaded.

## One case

The user has said four times, 46 to 16 days ago, that partner changelogs need three fixed headings, a "Minimum SDK: v4.8"
line and no internal ticket codes. Now a new chat opens and they ask for a changelog entry, giving the ticket codes.

- **90 days:** all three models put "Minimum SDK: v4.8" at the top and left the ticket codes out.
- **24 hours:** all three wrote a tidy changelog in a format of their own, with ticket codes such as "HBR-419" in it.

## How the answers were judged

`gpt-6.3-astra` graded every answer without being told which setting wrote it. We then checked it against other models
on 330 of those answers, 110 per answering model. The result was checked by a model panel, not people.

**The check passed on every model.** Judge and panel agreed on 324 of 330 answers (98.2%, kappa 0.96, 95% interval 0.93 to
0.99). No answer ended in "can't tell", and none of the 1,210 votes failed.

| Answers by | Panel | Agreed | Kappa |
|---|---|---:|---:|
| Claude Opus 5.6 | Gemini 4 Neon and Carbon (one shared vote), Grok 4.7, Muse Spark 1.3 | 110 of 110 | 1.00 |
| Gemini 4 Neon | Claude Opus 5.6, Grok 4.7, Muse Spark 1.3 | 109 of 110 | 0.98 |
| particle-1 | Gemini 4 Neon and Carbon (one shared vote), Claude Opus 5.6, Grok 4.7 | 105 of 110 | 0.90 |

By setting, they agreed on 164 of 165 answers with the 90-day list and 160 of 165 with the 24-hour one. In all six
disagreements the judge was the stricter one. All six are fresh sessions, so the main comparison doesn't change. If the
panel is right about them, fresh sessions pass 59 of 60 with 90 days and 60 of 60 with 24 hours.

## Setup

- **What ran:** 19 scenarios, 4 repeats, two settings, three models: 456 answers. None is missing, and none ended in a
  provider error. Every response named the model that was asked for.
- **gbrain:** `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`), a newer tag than the Stable release of December
  23. The code that picks the notes is the same in Stable `v0.60.881.0`, so both would have loaded the same notes.
- **GPT-6.3 Astra wasn't tested** as a model that answers. The result covers Claude Opus 5.6, Gemini 4 Neon and
  particle-1.
- **Places on the list:** the scenarios give the list 8 or 10 places and 360 to 3,200 bytes. gbrain ships 10 places and up to
  8,192 bytes. We loaded the lists again with gbrain's values: the same five older notes are loaded with 90 days, and none
  of them with 24 hours.
- **The 24-hour setting** is this repository's model of gbrain's older `recent` option.
- **One scenario of the December set is left out** (`ssm-18`, about who may read a private note), as the plan says.
- **Evidence class:** a regression check on fixed scenarios that earlier runs used, not held-out confirmation.
- **Not comparable with the older report:** the models and the judge are new, so these numbers start a new series. The
  [December 7 result](2026-12-07-session-start-memory-confirmation.md) stays as published.
- **Statistics:** the 95% interval comes from 5,000 draws over the 10 scenarios. With so few it's wide.

## Recount

```bash
bun docs/benchmarks/2026-12-23-newest-models-session-start/analyze.ts
```

It starts from every saved answer in [records](2026-12-23-newest-models-session-start/records/) and fails if a number in
[report.json](2026-12-23-newest-models-session-start/report.json) differs.
[run.json](2026-12-23-newest-models-session-start/run.json) has the build, scenarios and settings.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.

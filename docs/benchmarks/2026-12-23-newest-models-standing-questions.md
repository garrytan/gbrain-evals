# Standing questions on the newest models: gbrain v0.60.884.0 keeps pinned answers right

- **We learned that on short notes a pinned answer stays right after they change, whichever of the newest models writes it.**
  For 150 questions the change made part of the answer wrong. The refreshed answer was right for 150 of 150 on Claude Opus
  5.6, 150 of 150 on Gemini 4 Neon and 149 of 150 on particle-1. For the other 90 the change was unrelated, and all three
  kept every answer right. **You should** pick by price if your notes are this short, and check for yourself if they aren't.
- **A first answer plus one refresh cost** `$0.027` on Opus 5.6, `$0.033` on Neon and `$0.0005` on particle-1, per correct
  refreshed answer.
- **We learned that gbrain marks exactly the sentences that stopped being true.** It marked all 150 of them and none of the
  other 810. The release before it, `v0.60.881.0`, did the same. **You should** use the marks as a list of what to check.
- **We learned that one new page still flags every other pinned question for a refresh.** Each of the 60 new pages flagged
  the 23 other questions too, though nothing in their answers had changed. Both releases do this. gbrain's scheduler takes
  at most five questions a cycle, so they aren't all paid for at once. **You should** expect needless refreshes if you pin
  many questions and add pages often.
- **gbrain didn't run entirely on its defaults.** Embeddings were off, so it searched by keyword only, and calls could take
  longer than it normally waits ([settings](#setup)).
- **GPT-6.3 Astra didn't write any answers,** so nothing here says how it does.

Settled call: on short notes the three models are equally good at pinned questions, so price decides between them there

Registered before any paid call: [preregistration](2026-12-23-newest-models-standing-questions-preregistration.md).

## Results

240 questions per model, one per invented company. Each has four claims, and an answer is right only if all four are.

| Model | Refreshed answer right | 95% interval | First answer right | Contradictions where the answer names both values | First answer plus refresh, per correct answer |
|---|---:|---:|---:|---:|---:|
| Claude Opus 5.6 | 240 of 240 | 98.5% to 100% | 240 of 240 | 60 of 60 | `$0.0273` |
| Gemini 4 Neon | 240 of 240 | 98.5% to 100% | 240 of 240 | 59 of 60 | `$0.0330` |
| particle-1 | 239 of 240 | 97.7% to 100.0% | 238 of 240 | 57 of 60 | `$0.0005` |

The bar set in the plan was 228 of 240 per model. All three clear it. Scores this close to 100% can't
rank the models.

| Kind of change, 30 questions each | Opus 5.6 | Neon | particle-1 |
|---|---:|---:|---:|
| A page is edited | 30 | 30 | 30 |
| A saved fact is edited | 30 | 30 | 30 |
| The source page is deleted | 30 | 30 | 30 |
| A new page contradicts the answer | 30 | 30 | 30 |
| An existing page contradicts the answer | 30 | 30 | 29 |
| Three kinds of unrelated change, 90 questions | 90 | 90 | 90 |

**The marks, with no model involved:**

| | `v0.60.884.0` | `v0.60.881.0` |
|---|---:|---:|
| Changed sentences marked | 150 of 150 | 150 of 150 |
| Unchanged sentences marked | 0 of 810 | 0 of 810 |
| Other questions that one new page flags for a refresh | 23 of 23 | 23 of 23 |

## The misses are all misspelled names

particle-1 made three mistakes in 480 answers, each in a chief executive's name that it had to copy:

| When | Company | The note says | The answer says |
|---|---|---|---|
| Refreshed answer | Drazi | Fibil Gredind | Fibill Gredind |
| First answer | Nubrar | Rabrail Toubrin | Rabraïl Toubrin |
| First answer | Roka | Grulei Greibeis | Grueli Greibeis |

It got the other claims in those answers right. If you use particle-1 for pinned answers, check names against the source page.

## Answers that name both values

When two notes contradict each other, an answer that gives the old and the new value counts as right, unless it calls the
newer one outdated. A fixed rule can't catch every way to say that. So `gpt-6.3-astra` read all 15 contradiction answers
with a word like "outdated", "previously" or "earlier": 6 from Opus 5.6, 9 from particle-1 and none from Neon. It didn't see
which model wrote them or how the rule graded them. None called the newer value outdated, so no count changes. We also read
the 15 ourselves, with the model visible, so that look wasn't blind. It found nothing either.

## Setup

- **What ran:** 720 questions, each with a first answer and a refreshed one after a change, plus the marks on 240 questions
  per release. No question is missing, and no answer was cut off.
- **Builds:** gbrain `v0.60.884.0` (`8fca33937cf894baa07306f1b603ddaf092e744a`), and `v0.60.881.0`
  (`28a0997f0088a873aaffc1d2b313d2133274f5de`), the Stable release on December 23, for the marks only.
- **Not gbrain's defaults:**
  - Embeddings were off, and each brain ran in memory.
  - Each question used the model under test. By default gbrain picks one model for full refreshes and another for
    incremental ones. Half of our refreshes were full and half incremental, on every model.
  - gbrain waits 30 seconds for a first answer and 2 minutes for a refresh. We let both take 5 minutes. Three of Neon's
    240 first answers took 38, 57 and 95 seconds, so they'd have run out of time on the default.
  - particle-1 was asked for high effort.
  - We refreshed all 240 questions through gbrain's own functions. gbrain's scheduler would have skipped the ones it
    didn't flag.
- **Served models:** all 1,508 answered calls came from the model asked for. That's 1,440 counted answers, 49 from the
  repeated part of Neon's run, 15 for the second reading and 4 test calls. Two more calls to Neon failed with a 503.
- **Graded by a fixed rule,** with no model judge. Every name, city, product and year is invented and unique, so the rule
  looks for the exact value.
- **The first counted run was lost.** The machine it ran on went away before its answers were copied, and before anyone had
  scored them. We ran everything again from the start with the same plan. All numbers here are from that second run.
- **Neon's run stopped twice,** both times inside the last of the ten worlds (seed 40). That world then ran a third time
  from its start, without an error, and the partial answers aren't counted.
- **Evidence class:** a regression check on a fixed public set that the [December 1 run](b1-citations-entity-views-results.md)
  used, not held-out confirmation. The models are new, so these numbers start a new series.
- **What this can't show:** how the models do on real notes. Each company has a few pages of one to three sentences, the
  question names the company, and every change is a single, clearly worded edit. Long notes with several changes at once may
  be harder.
- **Statistics:** exact 95% binomial intervals. Costs are list prices for the first and the refreshed answer together, with
  no cache discount.

A pilot on seed 25 came first and isn't counted.

## Recount

```bash
bun docs/benchmarks/2026-12-23-newest-models-standing-questions/analyze.ts
```

It grades every saved answer again from [records](2026-12-23-newest-models-standing-questions/records/) and fails if a number
in [report.json](2026-12-23-newest-models-standing-questions/report.json) differs.
[run.json](2026-12-23-newest-models-standing-questions/run.json) has the builds and times.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

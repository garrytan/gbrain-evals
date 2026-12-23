# Standing questions on the newest models: gbrain v0.60.884.0 keeps pinned answers right

- **We learned that a pinned answer stays right after its notes change, whichever of the newest models writes it.** The
  refreshed answer was right for 240 of 240 questions on Claude Opus 5.6, 240 of 240 on Gemini 4 Neon and 239 of 240 on
  particle-1. **You should** pick the model by price: a correct answer cost `$0.027` on Opus 5.6, `$0.033` on Neon and
  `$0.0005` on particle-1.
- **We learned that gbrain marks exactly the sentences that stopped being true.** It marked all 150 of them and none of the
  other 810. The release before it, `v0.60.881.0`, did the same. **You should** trust the marks on your own pinned answers
  as a list of what to check.
- **We learned that one new page still wakes up every other pinned question.** Each of the 60 new pages asked for a refresh
  of the 23 other questions too, though nothing in their answers had changed. Both releases do this. **You should** expect
  to pay for more refreshes than you need if you pin many questions and add pages often.
- **gbrain ran with embeddings off,** so it searched by keyword only. We haven't measured whether that changes these numbers.
- **GPT-6.3 Astra didn't write any answers,** so nothing here says how it does.

Settled call: pinned questions work with any of the three models, so the choice is price

Registered before any paid call: [preregistration](2026-12-23-newest-models-standing-questions-preregistration.md).

## Results

240 questions per model, one per invented company. Each has four claims, and an answer is right only if all four are.

| Model | Refreshed answer right | 95% interval | First answer right | Contradictions where the answer names both values | Cost per correct answer |
|---|---:|---:|---:|---:|---:|
| Claude Opus 5.6 | 240 of 240 | 98.5% to 100% | 240 of 240 | 60 of 60 | `$0.0273` |
| Gemini 4 Neon | 240 of 240 | 98.5% to 100% | 240 of 240 | 59 of 60 | `$0.0330` |
| particle-1 | 239 of 240 | 97.7% to 100.0% | 238 of 240 | 57 of 60 | `$0.0005` |

The bar set in the plan was 228 of 240 per model. All three clear it. Differences this small aren't a ranking.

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
| Other questions that one new page sends for a refresh | 23 of 23 | 23 of 23 |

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
  (`28a0997f0088a873aaffc1d2b313d2133274f5de`), the Stable release on December 23, for the marks only. The older release
  can't call Claude Opus 5.6, so it writes no answers here.
- **Models:** called through gbrain's own gateway with its defaults. Half of the refreshes were full and half incremental,
  on every model.
- **Served models:** 1,510 responses, all from the model asked for. Two calls to Neon failed with a 503 and worked on the
  next try.
- **Not gbrain's defaults:** embeddings were off, and each brain ran in memory.
- **Graded by a fixed rule,** with no model judge. Every name, city, product and year is invented and unique, so the rule
  looks for the exact value.
- **The first counted run was lost.** The machine it ran on went away before its answers were copied, and before anyone had
  scored them. We ran everything again from the start with the same plan. All numbers here are from that second run.
- **Neon's run stopped once,** inside the last of the ten worlds (seed 40). That world ran again from its start, and the
  partial answers aren't counted.
- **Evidence class:** a regression check on a fixed public set that the [December 1 run](b1-citations-entity-views-results.md)
  used, not held-out confirmation. The models are new, so these numbers start a new series.
- **What this can't show:** the pages are short, each question has one clear answer, and every change is a single edit. Long
  notes with several changes at once may be harder.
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

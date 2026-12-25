# Remembering past chats on the newest models: gbrain answers correctly 5 to 6 points more often than plain Postgres search, and a reranker erases its retrieval lead

- **We learned that gbrain's search plus answers beats plain Postgres search without a reranker on all three newest
  models, on this test.** On 250 questions of the public LongMemEval-S set, gbrain is right 244, 236 and 237 times against 229, 223
  and 224 for Postgres on Claude Opus 5.6, Gemini 4 Neon and GPT-6.3 Astra: +6.0 points (95% interval 2.8 to 9.6), +5.2
  (1.6 to 9.2) and +5.2 (1.6 to 8.8), corrected `p` at most 0.022. **You should** expect about five or six more right
  answers in 100 on this public, tuned set when you point an agent at gbrain's default search instead of plain
  Postgres full-text-and-vector search.
- **We learned that gbrain's lead in finding the right sessions disappears once plain Postgres gets the same
  reranker.** gbrain reranks results with `rerank-3-lite` and plain Postgres didn't. On the 327 answerable questions
  that were searched, gbrain found every needed session on 315 (96.3%) against 290 (88.7%) for plain Postgres. With
  gbrain's reranker on its lists, plain Postgres reaches 322 (98.5%) using whole sessions, 2.1 points ahead of gbrain
  (95% interval 0.3 to 4.0), and 320 (97.9%) using passages, 1.5 ahead (-0.3 to 3.4). Where both arms found every
  needed session (209 questions), the answer scores are close and slightly favour Postgres (Opus 208 against 207, Neon
  205 against 202, Astra 207 against 206). No answers were built on the reranked Postgres lists, and gbrain without its
  reranker didn't run, so the answer lead is consistent with the retrieval gap and the reranker, not proof of which one
  causes it. **You should** match the reranker before reading this as a win for gbrain's index.
- **We learned that wrong answers come mostly from missing evidence, not from misreading it.** 82 of the 107 wrong
  answers (77%) missed at least one needed session among the five chats read: 16 of gbrain's 33 wrongs and 66 of
  Postgres's 74. Those 107 wrongs sit on only 37 questions. **You should** work on finding sessions before tuning how a
  model reasons over them.
- **Re-grading 257 answers with Gemini 4 Neon and Claude Opus 5.6 agrees with the first judge on 253 and 255.**
  Neither regrading model saw the arm, the answering model or the first grade; Opus 5.6 had been the first judge on
  Astra's answers. They call 4 and 2 of the 107 wrong answers right and none of the 150 right answers wrong. No result
  changes hands and no cell moves by more than 0.8 points (two answers of 250). No published grade was changed.

**This is not a held-out result.** LongMemEval-S is public and gbrain was tuned on this kind of question set. The
preregistered blind panel judge check did not run (see [Grading check](#grading-check)); the check reported here is a
substitute.
**What each side had.** gbrain `v0.60.885.0`: embeddings by `voyage-4`, reranking by `rerank-3-lite`, no fact extraction,
`balanced` search. Plain Postgres: embeddings by `text-embedding-3-large`, **no reranker**, no fact extraction. Each
arm's models read that arm's five whole sessions with their dates and the question's date, with the same prompt, so only
the choice of sessions differs. `particle-1` got no answers and isn't reported.

Settled call: gbrain's default search finds more needed sessions and answers more questions right than plain Postgres
search without a reranker on the newest models; on finding sessions, a reranker on plain Postgres matches or slightly
beats it.

Registered before any counted answer: [preregistration](2026-12-23-newest-models-longmemeval-preregistration.md), with
dated amendments for the build, embeddings, the reranker test and the size (250 questions). This report departs from the
preregistration's judge check; see [Grading check](#grading-check).

## One example

A person asks: "How many years older is my grandma than me?" The right answer is 43 years, from the grandma's age (75)
and the speaker's own age (32, implied in the chat). Postgres's five chats included the grandma's birthday chat but not
the one where the speaker implies their own age, so Opus 5.6 could only say, "I can't determine this." gbrain's five
included both and it answered 43. The answer depends on which five chats the model gets; the reader prompt and model
are the same in both arms.

## The experiment

- **Questions:** 250 of the 500 questions in the public [LongMemEval-S cleaned set](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)
  (sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`), drawn across all six types with seed 42: 44
  each of five types and all 30 about preferences. 13 of the 250 have no answer in the chats. The mix differs from the
  full set, so the per-type table and a full-set-weighted average are given below.
- **Answers:** both arms, three models, one answer per question: 1,500 answers, each with an answer and a yes/no grade
  in the published records. The records don't carry per-call finish metadata.
- **Models:** Claude Opus 5.6, Gemini 4 Neon and GPT-6.3 Astra, effort `medium`, at most 4,096 output tokens, no tools.
  Each read the top five sessions its arm returned, whole, in date order, with the same prompt.
- **Grading:** LongMemEval's own per-type grading prompts, one judge of another family per answer: GPT-6.3 Astra graded
  Opus and Neon answers, and Opus 5.6 graded Astra answers.
- **Primary metric:** for each model, the share of the 250 questions answered correctly with gbrain minus the share with
  Postgres, with a 95% bootstrap interval (10,000 draws over questions) and an exact McNemar test, Holm-corrected over
  the four planned models (`particle-1` ran no answers and counts as `p = 1`).
- **Runs** used gbrain `v0.60.885.0` (`cd4bc5aa8e69`) and the completed searches that were saved before the answer
  calls. The same 250 questions were searched by gbrain `v0.60.881.0` too; both releases found every needed session on
  the same questions (228 of 237 that got answers, 315 of 327 searched), though their ordered lists differ on 13 of the
  250 and 23 of the 350.

### Answers

| Model | gbrain | Plain Postgres | gbrain minus Postgres, points (95% interval) | Only gbrain / only Postgres | Holm `p` |
|---|---:|---:|---:|---:|---:|
| Claude Opus 5.6 | 244 of 250 (97.6%) | 229 of 250 (91.6%) | +6.0 (2.8 to 9.6) | 17 / 2 | 0.0029 |
| Gemini 4 Neon | 236 of 250 (94.4%) | 223 of 250 (89.2%) | +5.2 (1.6 to 9.2) | 18 / 5 | 0.0216 |
| GPT-6.3 Astra | 237 of 250 (94.8%) | 224 of 250 (89.6%) | +5.2 (1.6 to 8.8) | 17 / 4 | 0.0216 |
| **All three (descriptive)** | **717 of 750 (95.6%)** | **676 of 750 (90.1%)** | **+5.5** | 52 / 11 | |

Each model's interval is above zero and its corrected `p` is below 0.05, so gbrain leads on all three models it ran on.
The 13 questions with no answer in the chats were graded right 13, 13 and 11 times for gbrain and 13, 13 and 12 times
for Postgres, on the judge prompt for unanswerable questions.

Weighted to the full 500-question mix, gbrain scores 97.0%, 93.3% and 93.0% on Opus, Neon and Astra against Postgres's
90.0%, 87.1% and 87.4%.

**By question type** (gbrain / Postgres, right of questions in that type):

| Type | Questions | Opus 5.6 | Gemini 4 Neon | GPT-6.3 Astra |
|---|---:|---:|---:|---:|
| Single-session, user | 44 | 44 / 41 | 43 / 40 | 44 / 41 |
| Single-session, assistant | 44 | 44 / 44 | 44 / 44 | 44 / 44 |
| Single-session, preference | 30 | 29 / 26 | 27 / 25 | 29 / 25 |
| Multi-session | 44 | 42 / 37 | 38 / 34 | 39 / 35 |
| Knowledge update | 44 | 43 / 43 | 43 / 43 | 42 / 43 |
| Temporal reasoning | 44 | 42 / 38 | 41 / 37 | 39 / 36 |

The single-session assistant questions are at 100% for both arms on all three models, so they can't show a difference.

### Finding the sessions

Strict top five: every needed session is among the first five returned. On the 237 answerable questions among the 250
that got answers, the arms found all needed sessions on:

| Search | Questions with every needed session found | Share | Against plain Postgres, points (95% interval) |
|---|---:|---:|---:|
| gbrain `v0.60.885.0` | 228 | 96.2% | +7.6 (4.2 to 11.4) |
| gbrain `v0.60.881.0` | 228 | 96.2% | +7.6 (4.2 to 11.4) |
| Plain Postgres | 210 | 88.6% | |
| Plain Postgres + gbrain's reranker, whole sessions | 233 | 98.3% | +9.7 (6.3 to 13.5) |
| Plain Postgres + gbrain's reranker, passages | 231 | 97.5% | +8.9 (5.5 to 12.7) |

On all 327 answerable questions that were searched for this run, gbrain found every needed session on 315 (96.3%) and
plain Postgres on 290 (88.7%): +7.6 points (4.6 to 10.7). Plain Postgres with gbrain's reranker reached 322 (98.5%) with
whole sessions and 320 (97.9%) as passages. That puts Postgres with gbrain's reranker **2.1 points ahead** of gbrain
(95% interval 0.3 to 4.0) with whole sessions, and 1.5 ahead with passages (-0.3 to 3.4). The preregistered check that
the lead no longer stays above zero once Postgres has the reranker is met. As a side result, gbrain with Postgres's
embedding model found every needed session on 315 of 327, and the previous release on 314.

**When both arms found every needed session** (209 of the 250), the answer scores are close, with Postgres slightly
ahead:

| Model | gbrain | Plain Postgres |
|---|---:|---:|
| Claude Opus 5.6 | 207 | 208 |
| Gemini 4 Neon | 202 | 205 |
| GPT-6.3 Astra | 206 | 207 |

## Grading check

The preregistration made a 200-answer shared sample for `gemini-4-neon` and `particle-1`, plus a blind panel, a gate
for publishing. That check did not run: the counted run paused before it and `particle-1` has no answers. **The check
below is a substitute and does not satisfy that preregistered gate.** It covers 257 answers: all 107 that the first
judge graded wrong and 150 graded right, 25 right answers from each arm and model, drawn with a fixed seed
(`2026-12-24-lme-judge-check`). `gemini-4-neon` and `claude-opus-5-6` graded each answer again with the repository's
LongMemEval judge call (`eval/runner/memory-qa/qa-v2.ts`, `judgeResponse`) and the same per-type prompts, without
seeing the arm, the answering model or the first grade. They are regrading models, not new independent judges: Opus 5.6
was the first judge on every GPT-6.3 Astra answer, so its agreement there compares it with itself, and it also regraded
Opus answers, its own family. Gemini 4 Neon had not judged the first pass. No published grade was changed by hand.

| Regrading model | Agrees with the first judge | Agrees on the 107 wrong | Agrees on the 150 right | Wrong answers it would call right |
|---|---:|---:|---:|---:|
| Gemini 4 Neon | 253 of 257 (98.4%) | 103 of 107 | 150 of 150 | 4 |
| Claude Opus 5.6 | 255 of 257 (99.2%) | 105 of 107 | 150 of 150 | 2 |

The two regrading models agree with each other on 255 of 257 answers, and all three grades agree on 253. Neither turned
any of the 150 right answers wrong. Four wrong answers were called right by at least one regrading model: `75832dbd`
and `a89d7624` (gbrain, Gemini 4 Neon, preference questions) by both, and `gpt4_31ff4165` and `b46e15ed` (Postgres,
GPT-6.3 Astra) by Neon only. The wrong-answer audit, which wasn't preregistered, had already marked the two preference answers as unsure grading
calls.

**If the regrading models' grades were used instead of the first judge's:** Gemini 4 Neon would leave gbrain's wrong
counts at 6, 12 and 13 (Opus, Neon, Astra) and Postgres's at 21, 27 and 24; Opus 5.6 would leave gbrain at 6, 12 and
13 and Postgres at 21, 27 and 26. That moves the total of wrong answers from 107 to 103 (Neon) or 105 (Opus 5.6). The
largest change in any of the six arm-by-model cells is two answers, 0.8 points of 250. gbrain stays ahead on every model
under either. So the published grades stay as the first judge gave them and the result holds.

## Why answers were wrong

Every wrong answer got one main cause from `wrong-answers-by-cause.jsonl`. Where "not found" fit, a needed session was
absent from the five retrieved sessions. When all evidence was in those five, the sessions and the answer were read.

| Cause | gbrain Opus | gbrain Neon | gbrain Astra | Postgres Opus | Postgres Neon | Postgres Astra | All |
|---|---:|---:|---:|---:|---:|---:|---:|
| Not found | 4 | 6 | 6 | 20 | 23 | 23 | **82** |
| Found but not used | 1 | 3 | 2 | 1 | 3 | 0 | **10** |
| Wrong date | 0 | 1 | 2 | 0 | 0 | 1 | **4** |
| Wrong person | 0 | 0 | 0 | 0 | 0 | 0 | **0** |
| Judge wrong | 0 | 0 | 0 | 0 | 0 | 1 | **1** |
| Other | 1 | 4 | 3 | 0 | 1 | 1 | **10** |
| **Total** | **6** | **14** | **13** | **21** | **27** | **26** | **107** |

The 82 "not found" wrongs are 28 temporal-reasoning, 22 multi-session, 17 single-session-preference, 9
single-session-user and 6 knowledge-update wrong answers, on 24 distinct questions. In 41 of the 82 the model had only part of the needed sessions, and
in the other 41 none of them. The 10 "other" wrongs include 3 answers that counted evidence from a session that wasn't
needed, 2 that let a non-needed session override the needed value, 3 that answered questions the dataset marks
unanswerable, and 2 preference answers the judge penalized for padding.

**By question.** The 107 wrong answers come from only 37 distinct questions: 7 questions were wrong in one run, 5 in
two, 17 in three, 4 in four, 1 in five and 3 in all six runs (`d6233ab6`, `gpt4_468eb064`, `gpt4_7abb270c`). Thirty of
the 37 were wrong more than once. One question can therefore contribute up to six wrong answers, so the 107 wrong
answers are not 107 independent question results.

**Examples** (question id, arm / model):

- **`0977f2af`, gbrain / Opus, not found.** "What new kitchen gadget did I invest in before getting the Air Fryer?"
  Right: Instant Pot. The Instant Pot chat wasn't retrieved; only the Air Fryer chat was.
- **`51a45a95`, gbrain / Neon, found but not used.** "Where did I redeem a $5 coupon on coffee creamer?" Right: Target.
  The needed session was rank 1 and held the store; the answer said the store wasn't mentioned.
- **`gpt4_468eb063`, gbrain / Astra, wrong date.** "How many days ago did I meet Emma?" Right: 9 days ago. The needed
  chat was read, but the answer dated the coffee-shop meeting with Emma a week before April 11 and so said 16 days.
- **`dd2973ad`, Postgres / Astra, judge wrong.** The answer quoted the dataset's own 2 AM bedtime, then added a caveat;
  the judge marked it wrong. The audit called this an unsure grading call.

## What to use and what to avoid

- Use gbrain's default search (reranker on) when you ask an agent to recall past chats: it finds more of the right
  sessions than plain Postgres search without a reranker, and its answers are more often right on this test.
- If you compare search backends, match the reranker on both sides. Plain Postgres with gbrain's `rerank-3-lite` found
  every needed session on slightly more questions than gbrain did here.
- Don't read this as proof that gbrain's index finds more than plain Postgres's, or that a model remembers better with
  it: each arm read its own five whole sessions with the same prompt and dates, and the answer lead may come from the
  reranker, which only gbrain had. No answers ran on the reranked Postgres lists, and no gbrain arm ran without its
  reranker.
- **Tuning and limits.** LongMemEval-S is public and gbrain was tuned on this kind of question set, so this is a
  regression check, not held-out confirmation. Only 250 of 500 questions ran, with a different type mix than the full
  set (per-type numbers and a full-set-weighted average are above). `particle-1` didn't run. Only three models and no
  tools were used. The chat sessions themselves are not in the records (they are in the public dataset identified
  above); records hold session ids, and model answers may quote short passages from them. The grading check is by two
  models, not a blind panel of people. These numbers apply to gbrain `v0.60.885.0` with its `voyage-4` embeddings and
  `rerank-3-lite`. The gbrain searches with OpenAI embeddings (`new-openai` and `previous-openai` above) and the
  Postgres-with-reranker runs were retrieval only; no other embeddings or rerankers answered questions, and no other
  gbrain version did. The reranker's own effect on answer accuracy was not ablated,
  and Postgres's embeddings differ from gbrain's. The preregistration's amendment estimated that a difference under
  about 6 points would be written as no difference we could measure; the +5.2 point intervals for Neon and Astra lie
  above zero, so the formal rule calls them leads.

## Reproduce and inspect

```bash
bun docs/benchmarks/2026-12-24-newest-models-longmemeval/analyze.ts
```

It recounts every number in [report.json](2026-12-24-newest-models-longmemeval/report.json) from
[records](2026-12-24-newest-models-longmemeval/records/) and fails if one differs: the 1,500 answers
(`answers.jsonl`), the needed-session ids (`needed-sessions.json`), the retrieved top five lists for each arm
(`search/*.jsonl` and `ids.txt`), the per-answer wrong-answer causes (`wrong-answers-by-cause.jsonl`) and the judge check
(`judge-check.jsonl`). [run.json](2026-12-24-newest-models-longmemeval/run.json) has the builds and settings.
Re-running the judge check needs model keys and is not part of the recount.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator.
Garry Tan runs Y Combinator.
